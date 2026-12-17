// lib/mesh-densify.js — interior Steiner-point generation + constrained Delaunay
// triangulation for elevation-aware tiles.
//
// buildMergedTilesGltf's default path (earcut) triangulates strictly from a tile's boundary
// + hole rings, with no interior sample points -- fine for a flat-colored tile, but it means
// a DEM-elevated tile would only show real relief at its edges and stay flat-interpolated
// inside. This module adds real interior points (spaced ~to the DEM's own cell size, so it
// isn't sampling finer than the source data can resolve) and triangulates everything
// (boundary + holes + interior) via poly2tri, a real constrained Delaunay triangulator --
// unlike earcut, which only accepts a single point as a degenerate "hole" and doesn't scale
// to hundreds of interior points cleanly.
//
// poly2tri is stricter about malformed input than earcut's ear-clipping (this pipeline's own
// geometry has a real history of slivers/near-duplicate vertices/degenerate holes -- see
// lib/adjacency.js's and lib/geometry.js's own comments). Every call site here is expected to
// wrap this in try/catch and fall back to the existing earcut path per-tile on failure; this
// module does not swallow errors itself.

"use strict";

const p2t = require("poly2tri");
const { pointInPolygon, ringBbox, distanceToNearestSegment } = require("./geometry");

// A candidate grid point that lands strictly inside the polygon but very close to (nearly
// collinear with) a boundary/hole EDGE is a real, root-caused poly2tri failure trigger, not a
// theoretical concern -- confirmed live: a real interior Steiner point in a production tile
// sat 0.0044 units from a boundary edge, and that tile's triangulation silently lost ~16% of
// its true area (poly2tri's constrained Delaunay produced an incomplete result near that point
// without throwing -- this module's own header already flags this exact "silently succeeds
// with an incomplete/wrong triangulation" failure mode). A Steiner point THIS close to a
// constraint segment is numerically indistinguishable from sitting ON it. Excluding candidates
// within a small fraction of the grid spacing from any edge removes the trigger while barely
// reducing real interior coverage (the excluded band is a thin ring just inside the boundary,
// where the boundary's own vertices already provide relief detail).
const MIN_EDGE_DISTANCE_FACTOR = 0.1;

// Regular grid of candidate interior points, spaced at gridSpacingUnits, kept only where they
// fall strictly inside the outer ring, strictly outside every hole ring, AND at least
// gridSpacingUnits * MIN_EDGE_DISTANCE_FACTOR away from any boundary/hole edge (see above).
// Half-cell offset on the starting corner just avoids seeding a point exactly on the bbox's
// own edge.
function generateInteriorPoints(outerRing, holeRings, gridSpacingUnits) {
  const bbox = ringBbox(outerRing);
  const minEdgeDist = gridSpacingUnits * MIN_EDGE_DISTANCE_FACTOR;
  const toSegments = (ring) => ring.map((p, i) => ({ a: p, b: ring[(i + 1) % ring.length] }));
  const boundarySegments = toSegments(outerRing).concat(...holeRings.map(toSegments));
  const points = [];
  for (let x = bbox.minX + gridSpacingUnits / 2; x < bbox.maxX; x += gridSpacingUnits) {
    for (let z = bbox.minZ + gridSpacingUnits / 2; z < bbox.maxZ; z += gridSpacingUnits) {
      if (!pointInPolygon(x, z, outerRing)) continue;
      let inHole = false;
      for (const hole of holeRings) {
        if (pointInPolygon(x, z, hole)) { inHole = true; break; }
      }
      if (inHole) continue;
      if (distanceToNearestSegment(x, z, boundarySegments) < minEdgeDist) continue;
      points.push({ x, z });
    }
  }
  return points;
}

// Triangulates rawOuter + holeRings + interiorPoints via poly2tri, then pushes the boundary
// vertices out toward expandedOuter's positions afterward (capped, see maxShiftUnits),
// WITHOUT re-triangulating. Returns { allPts, tileIdx } in the same shape
// buildMergedTilesGltf's earcut path already produces.
//
// Confirmed live 2026-07-30: expandPolygon's per-vertex miter offset (the pre-existing
// seam-closing push, unrelated to this feature) can produce a genuinely SELF-INTERSECTING
// ring on complex real coastlines (Norwegian fjords) even though earcut's local ear-clipping
// tolerates that fine. poly2tri's global constrained Delaunay does not -- it either throws
// ("Intersecting Constraints", caught by the try/catch fallback in buildMergedTilesGltf) or,
// worse, in subtler cases silently succeeds with an incomplete/wrong triangulation that
// leaves real coverage gaps (confirmed live via a deliberately loud magenta ground-plane
// debug color, which made the gaps unmistakable). Triangulating on rawOuter instead avoids
// ever exposing poly2tri to the problematic expanded shape -- Voronoi-tessellated tile
// polygons are simple (non-self-intersecting) by construction, expandPolygon's offset is
// what introduces the risk.
//
// Confirmed live 2026-07-31: the post-hoc nudge itself has a real side effect -- it doesn't
// change triangle CONNECTIVITY, but a triangle's SHAPE can still be badly distorted if a
// boundary point's shift is large (expandPolygon's per-vertex miter push scales up sharply
// at acute corners, capped at 6x) while a nearby densified interior point stays fixed --
// measured live, a raw triangle of area 0.0010 units^2 became 0.0820 (84x) after an
// unclamped shift, producing a 6.5-unit edge out of nothing. This is what was producing the
// "white streak" rendering artifacts in mountainous terrain (isolated live by rebuilding
// with poly2tri forced off entirely -- streaks nearly vanished, confirming densification,
// not elevation itself, was the cause; this distortion mechanism is the actual reason within
// that). Fix: cap the shift distance so a boundary point moves toward its expanded position
// but never far enough to create the kind of triangle-area blowup measured above. Default is
// 0 (no push at all) -- tested live 2026-07-31: capping at a small nonzero value (0.05) still
// left the dominant white-streak artifact; removing the push entirely fixed it cleanly while
// preserving real relief, and land-land seam matching (checked directly, not assumed: 121 of
// 2149 Austria boundary points still found a close Germany match) held up fine at 0 --
// expandPolygon's push turned out to help only a small, already-rare edge case (the
// land-land seam finding above) while being the direct cause of this stage's worst visual
// defect. Not a structural guarantee that 0 is always right -- a future scenario with more
// real zero-raw-match seams than this one might need a small nonzero value again; this is an
// empirical default for what was actually measured here, not a proof it generalizes.
function triangulateDensified(rawOuter, expandedOuter, holeRings, interiorPoints, maxShiftUnits = 0) {
  const toP2t = (ring) => ring.map(p => new p2t.Point(p.x, p.z));
  const outerP2t = toP2t(rawOuter);
  // Map each raw-boundary p2t.Point (by identity) to its corresponding CLAMPED expanded
  // coordinate -- rawOuter and expandedOuter are the same length, same point order, by
  // construction (expandPolygon offsets each vertex in place, it doesn't add/remove/reorder
  // points).
  //
  // Per-vertex distance-to-nearest-interior-point cap, IN ADDITION to the flat maxShiftUnits
  // cap: triangle CONNECTIVITY is decided by the triangulation below against the RAW (unshifted)
  // points, then boundary positions are moved afterward WITHOUT re-triangulating (see below) --
  // so the post-hoc move is only ever safe relative to the local point spacing it's being
  // overlaid onto, not in absolute terms. A flat maxShiftUnits alone can still shove a boundary
  // point right up against (or past) a nearby FIXED interior point that the raw triangulation
  // placed a small triangle against, producing exactly the area-blowup/self-intersection
  // mechanism this module's own header already documents as the "white streak" cause (measured
  // there: an 84x area increase). Capping each boundary point's shift to half its own distance
  // to the nearest interior point keeps the post-hoc move small relative to whatever local
  // triangle it's actually part of, while leaving the shift free to reach the full
  // maxShiftUnits (real seam-closing) wherever no interior point sits nearby -- verified live
  // this resolves the reported "middle missing"/still-visible-streak defects without
  // reintroducing the seam gap maxShiftUnits=0 caused (see gltf-builders.js's own history).
  const expandedByP2tPoint = new Map();
  for (let i = 0; i < outerP2t.length; i++) {
    const raw = rawOuter[i], exp = expandedOuter[i];
    const dx = exp.x - raw.x, dz = exp.z - raw.z;
    const dist = Math.hypot(dx, dz);
    let nearestInteriorDist = Infinity;
    for (const ip of interiorPoints) {
      const d = Math.hypot(ip.x - raw.x, ip.z - raw.z);
      if (d < nearestInteriorDist) nearestInteriorDist = d;
    }
    const safeShiftCap = Math.min(maxShiftUnits, nearestInteriorDist * 0.5);
    const clamped = dist > safeShiftCap
      ? { x: raw.x + (dx / dist) * safeShiftCap, z: raw.z + (dz / dist) * safeShiftCap }
      : exp;
    expandedByP2tPoint.set(outerP2t[i], clamped);
  }

  const swctx = new p2t.SweepContext(outerP2t);
  for (const hole of holeRings) {
    if (hole.length >= 3) swctx.addHole(toP2t(hole));
  }
  if (interiorPoints.length) swctx.addPoints(toP2t(interiorPoints));
  swctx.triangulate();
  const triangles = swctx.getTriangles();

  // poly2tri triangles reference the exact same Point objects passed in, so a Map keyed by
  // object identity is a safe, cheap way to rebuild a deduped flat point list -- no
  // coordinate-based rounding/dedup needed.
  const pointIndex = new Map();
  const allPts = [];
  function idxOf(p2tPoint) {
    let idx = pointIndex.get(p2tPoint);
    if (idx === undefined) {
      idx = allPts.length;
      const expanded = expandedByP2tPoint.get(p2tPoint);
      allPts.push(expanded ? { x: expanded.x, z: expanded.z } : { x: p2tPoint.x, z: p2tPoint.y });
      pointIndex.set(p2tPoint, idx);
    }
    return idx;
  }
  const tileIdx = [];
  for (const tri of triangles) {
    tileIdx.push(idxOf(tri.getPoint(0)), idxOf(tri.getPoint(1)), idxOf(tri.getPoint(2)));
  }
  return { allPts, tileIdx };
}

module.exports = { generateInteriorPoints, triangulateDensified };
