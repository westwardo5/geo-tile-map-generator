// lib/voronoi.js — Voronoi cell math and sub-tile seed generation (from existing build scripts).

"use strict";

const polyClip = require("polygon-clipping");
const { polygonArea2D, pointInPolygon, ringBbox } = require("./geometry");

// Small seeded PRNG (public-domain mulberry32) so a scenario regeneration is deterministic --
// generateSeeds previously called Math.random() directly, meaning two runs of the same scenario
// could produce slightly different tile geometry. Callers seed one
// instance per region (e.g. from hashStringToSeed(region.id)) so results stay stable across
// reruns but still vary sensibly region-to-region.
function mulberry32(seed) {
  let s = seed | 0;
  return function () {
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// djb2-style string hash -> 32-bit int, for turning a region id into a stable PRNG seed.
function hashStringToSeed(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return h;
}

function clipHalfPlane(poly, n, c) {
  if (poly.length === 0) return poly;
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const A = poly[i], B = poly[(i+1)%poly.length];
    const dA = A.x*n.x + A.y*n.y - c;
    const dB = B.x*n.x + B.y*n.y - c;
    if (dA <= 1e-9) out.push(A);
    if ((dA <= 1e-9) !== (dB <= 1e-9)) {
      const t = dA / (dA - dB);
      out.push({ x: A.x + t*(B.x - A.x), y: A.y + t*(B.y - A.y) });
    }
  }
  return out;
}

// seed/others may carry an optional `.weight` (population-derived, see build_geo_tiles.js) --
// weight 0 (or absent) reproduces the original unweighted equidistant bisector exactly (verified
// algebraically: the offset below is c = n·mid + (seed.weight-o.weight)/2, which collapses to the
// plain n·mid perpendicular-bisector offset when both weights are 0. A higher-weight seed's cell
// bulges outward at the expense of its
// lower-weight neighbors, without changing the clipping algorithm itself.
function voronoiCell(seed, others, bbox) {
  let poly = [
    { x: bbox.minX, y: bbox.minZ }, { x: bbox.maxX, y: bbox.minZ },
    { x: bbox.maxX, y: bbox.maxZ }, { x: bbox.minX, y: bbox.maxZ },
  ];
  const seedW = seed.weight || 0;
  for (const o of others) {
    const n = { x: o.x - seed.x, y: o.y - seed.y };
    const mid = { x: (seed.x + o.x) / 2, y: (seed.y + o.y) / 2 };
    const c = n.x * mid.x + n.y * mid.y + (seedW - (o.weight || 0)) / 2;
    poly = clipHalfPlane(poly, n, c);
    if (poly.length === 0) break;
  }
  return poly;
}

// ---- Sub-tile seed generation ------------------------------------------

// opts: { rng, avoidPoints } -- rng is a () => [0,1) function (default Math.random, but callers
// should pass a seeded mulberry32(hashStringToSeed(regionId)) instance for determinism, see
// above). avoidPoints (optional, [{x,z}, ...]) are extra points -- e.g. Stage 1a's real-city
// anchor seeds -- that count toward the Poisson-disk minimum-distance exclusion but are never
// added to the returned array; this keeps filler seeds from landing right on top of an anchor
// without needing the caller to post-filter or this function to know anything about anchors
// specifically.
function generateSeeds(ring, holeRings, regionId, count, opts) {
  if (count <= 0) return [];
  const rng = (opts && opts.rng) || Math.random;
  const avoidPoints = (opts && opts.avoidPoints) || [];
  // Optional variable-density seeding -- densityAnchors (real city
  // positions, typically the same anchors generateAnchoredSeeds already placed) bias filler seed
  // SPACING itself, not just the power-diagram bisector -- denser near a real settlement, sparser
  // far from one. Added after live testing showed weighting the bisector alone (constant seed
  // density everywhere) reproduces HOI4's compactness numbers but NOT its right-skewed size
  // distribution (measured live: mean/median area ratio 1.05 vs. HOI4's real ~3.2-3.4x) --
  // density, not just boundary-pull, is what actually drives that shape. Purely additive: with no
  // densityAnchors, behavior is identical to before.
  const densityAnchors = (opts && opts.densityAnchors) || [];
  const densityMinFactor = (opts && opts.densityMinFactor) ?? 0.4; // near an anchor: candidates this much closer allowed
  const densityMaxFactor = (opts && opts.densityMaxFactor) ?? 2.0; // far from any anchor: candidates must be this much farther apart
  const bb = ringBbox(ring);
  // Spacing MUST derive from the polygon's own fillable area, not its bounding-box rectangle --
  // an irregular/elongated shape (a coastline-hugging sea, or a bbox-clipped ocean remainder that
  // is mostly a thin wedge) can have a true area far smaller than its bbox. Sizing spacing off
  // the bbox then makes the grid too coarse for the shape's actual width, starves the
  // Poisson-disk candidate pool, and produces a single row of degenerate elongated slivers along
  // the polygon's long axis instead of compact cells (confirmed live: region_sea_mediterranean_
  // sea and region_sea_north_atlantic_ocean tiles with bbox-diagonal^2/area ratios up to 278,
  // rendering as long diagonal stripes cutting across open water).
  let area = polygonArea2D(ring.map(p => [p.x, p.z]));
  for (const h of (holeRings || [])) area -= polygonArea2D(h.map(p => [p.x, p.z]));
  area = Math.max(area, 1e-6);
  const spacing = Math.sqrt(area / count) * 0.8;
  // Falloff distance over which local density transitions from dense (near an anchor) to sparse
  // (far from every anchor) -- a multiple of this region's own characteristic seed spacing, so it
  // scales with the region rather than being a fixed absolute unit that wouldn't generalize
  // across scenarios/zoom levels.
  const densityFalloffRadius = spacing * 4;
  // Grid resolution must be fine enough to actually supply candidates at the DENSEST desired
  // spacing (near an anchor) -- generating only at the old uniform `spacing` starves the
  // Poisson-disk pool exactly where density is supposed to be highest, since raw grid points
  // would already be farther apart than the tighter minDist a dense zone is allowed to use.
  const gridSpacing = densityAnchors.length ? spacing * densityMinFactor : spacing;
  function localDensityFactor(x, z) {
    if (!densityAnchors.length) return 1;
    let best = Infinity;
    for (const a of densityAnchors) {
      const d = Math.hypot(a.x - x, a.z - z);
      if (d < best) best = d;
    }
    const t = Math.min(1, best / densityFalloffRadius);
    return densityMinFactor + (densityMaxFactor - densityMinFactor) * t;
  }

  const insideHole = (x, z) => (holeRings || []).some(h => pointInPolygon(x, z, h));

  const candidates = [];

  // Guarantee seed candidates directly around each hole (e.g. a small isolated island) BEFORE
  // the regular grid below, so the Poisson-disk thinning locks them in first. Without this, an
  // isolated hole sitting in an otherwise sparse area may end up with no nearby grid candidate at
  // all, and whichever seed ends up nearest has to stretch its Voronoi cell from wherever it
  // actually sits just to wrap the hole -- confirmed live as the residual Mediterranean Sea
  // "bridging quad" reaching from Sicily's coast to an isolated islet. Candidate count scales
  // with the hole's own size
  // (bbox diagonal relative to spacing) so a small islet gets a handful and a larger excluded
  // landmass gets proportionally more, capped to avoid unbounded growth on extreme cases.
  for (const hole of (holeRings || [])) {
    const hb = ringBbox(hole);
    const hcx = (hb.minX + hb.maxX) / 2, hcz = (hb.minZ + hb.maxZ) / 2;
    const hDiag = Math.hypot(hb.maxX - hb.minX, hb.maxZ - hb.minZ);
    const hRadius = hDiag / 2;
    const n = Math.max(4, Math.min(12, Math.ceil(hDiag / spacing) * 2));
    for (let a = 0; a < n; a++) {
      const angle = (a / n) * Math.PI * 2;
      // Margin beyond the hole's own bounding radius MUST stay generous -- a candidate placed too
      // close to the hole/region boundary produced a genuinely degenerate (near-zero-area)
      // Voronoi cell after clipVoronoiToRegion's hole subtraction, which clipVoronoiToRegion then
      // drops entirely (a "Degenerate clip" warning), leaving an uncovered GAP in the tile mosaic
      // -- confirmed live: the residual Sicily-area artifact was not a rendered tile at all, but
      // the ground plane showing through a missing-tile hole, which is exactly why searching
      // every tile's polygon for it kept finding nothing. A full spacing unit of clearance keeps
      // the anchor cell's own Voronoi region comfortably non-degenerate while still anchoring it
      // close enough to prevent the original elongated-bridging-cell problem.
      const ox = hcx + Math.cos(angle) * (hRadius + spacing * 1.0);
      const oz = hcz + Math.sin(angle) * (hRadius + spacing * 1.0);
      if (pointInPolygon(ox, oz, ring) && !insideHole(ox, oz)) candidates.push({ x: ox, z: oz });
    }
  }

  for (let z = bb.minZ + gridSpacing*0.5; z < bb.maxZ; z += gridSpacing) {
    for (let x = bb.minX + gridSpacing*0.5; x < bb.maxX; x += gridSpacing) {
      // Jitter to avoid grid alignment artifacts in Voronoi
      const jx = x + (rng() - 0.5) * gridSpacing * 0.3;
      const jz = z + (rng() - 0.5) * gridSpacing * 0.3;
      if (pointInPolygon(jx, jz, ring) && !insideHole(jx, jz)) candidates.push({ x: jx, z: jz });
    }
  }

  // When density-biasing, evaluate closest-to-an-anchor candidates FIRST -- otherwise the greedy
  // Poisson-disk pass below could exhaust its `count` quota on far-scattered sparse-zone points
  // before ever reaching a genuinely dense zone (candidates are otherwise visited in plain grid
  // scan order, which has no relationship to anchor proximity), silently flattening the intended
  // density gradient back out.
  if (densityAnchors.length) {
    candidates.sort((a, b) => localDensityFactor(a.x, a.z) - localDensityFactor(b.x, b.z));
  }

  if (candidates.length >= count) {
    // Poisson-disk thin: keep first N with minimum distance -- also kept at least minDist away
    // from any caller-supplied avoidPoints (real anchor seeds), so filler never crowds an anchor.
    // minDist is spatially-varying when densityAnchors is set (see localDensityFactor above);
    // otherwise identical to the original constant-spacing behavior.
    const kept = [];
    for (const c of candidates) {
      const minDist = spacing * 0.5 * localDensityFactor(c.x, c.z);
      const farFromAvoid = avoidPoints.every(a => Math.hypot(a.x - c.x, a.z - c.z) >= minDist);
      const farFromKept = kept.every(k => Math.hypot(k.x - c.x, k.z - c.z) >= minDist);
      if (farFromAvoid && farFromKept) kept.push(c);
      if (kept.length >= count) break;
    }
    if (kept.length >= count) return kept;
  }

  // Fallback: centroid + radial offsets
  const cx = (bb.minX + bb.maxX) / 2, cz = (bb.minZ + bb.maxZ) / 2;
  const r = Math.min(bb.maxX - bb.minX, bb.maxZ - bb.minZ) * 0.25;
  const pts = [{ x: cx, z: cz }];
  for (let i = 1; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(angle) * r, z: cz + Math.sin(angle) * r });
  }
  return pts;
}

// Stage 1a anchor + filler seeding (see build_geo_tiles.js/plan): `anchors` are real,
// already-world-projected, already-population-sorted-descending candidate points
// ({x, z, weight, name, popMax}) for this region -- typically GeoNames points resolved via
// point-in-polygon against `ring`/`holeRings` by the caller. Takes up to `ceil(count * anchorRatio)`
// of them as anchor seeds (kept in their real position, never relocated -- the whole point of an
// anchor is that it's a real place), then fills the remainder via the existing generateSeeds,
// seeded+avoid-aware so filler never lands on top of an anchor or reproduces run-to-run jitter.
// Returns [{x, z, weight, isAnchor, name?}, ...], length <= count (fewer only if the region is too
// small for `generateSeeds`' own fallback to produce a full set, same as generateSeeds itself).
function generateAnchoredSeeds(ring, holeRings, regionId, count, anchors, anchorRatio, rng) {
  if (count <= 0) return [];
  const anchorBudget = Math.min((anchors || []).length, Math.max(0, Math.ceil(count * (anchorRatio ?? 0.1))));
  const usedAnchors = (anchors || []).slice(0, anchorBudget).map(a => ({
    x: a.x, z: a.z, weight: a.weight || 0, isAnchor: true, name: a.name, popMax: a.popMax,
  }));
  const fillerCount = Math.max(0, count - usedAnchors.length);
  // densityAnchors: filler seeds pack tighter near real anchors and spread out farther away (see
  // generateSeeds' own comment for why this is needed on top of the power-diagram weighting) --
  // reuses the exact same anchor positions already used for avoidPoints, no extra input needed.
  const filler = generateSeeds(ring, holeRings, regionId, fillerCount, { rng, avoidPoints: usedAnchors, densityAnchors: usedAnchors })
    .map(s => ({ x: s.x, z: s.z, weight: 0, isAnchor: false }));
  return [...usedAnchors, ...filler];
}

// ---- Polygon clipping: Voronoi cell ∩ region polygon -------------------

// polygon-clipping expects rings as [[x,y], ...] (closed)
function toClipRing(pts) {
  const ring = pts.map(p => [p.x, p.z]);
  ring.push(ring[0]); // close
  return ring;
}

// Returns an ARRAY of { outerRing, holeRings } fragments (never null -- empty array on total
// failure). MUST bulk-subtract every supplied hole in ONE polyClip.difference call, not one hole
// at a time -- an earlier version looped holes sequentially and, after each single-hole
// subtraction, collapsed the result back down to "the largest single ring" (discarding whatever
// hole ring that step had just created), which silently UNDID every earlier hole in the same
// loop. Confirmed live: a Voronoi cell spanning both Sicily and Sardinia (a real case at low
// seaTilesPerRegion for a region as large as "Mediterranean Sea") only ever ended up excluding
// whichever island was processed last -- the other kept showing as water directly on top of the
// land, and the same root cause affected Cyprus in scenarios where its cell also contains
// another nearby island/exclave. Same bulk-call fix already applied to clipOpAllParts for the
// sea-derivation path (build once, subtract everything in one pass).
//
// MUST ALSO keep every resulting fragment, not just the single largest-area one -- a Voronoi
// cell near a cluster of several nearby islands (the Aegean/Balearic archipelagos, e.g.) can
// legitimately split into multiple disjoint water fragments once every hole in the cell's
// vicinity is subtracted, and each one is real, non-degenerate water area. Confirmed live via a
// ground-plane color-swap diagnostic (temporarily rendering the ground bright red): whichever
// fragment(s) weren't "the largest" showed as a red gap -- a real missing tile, not a rendering
// artifact -- clustered specifically around island groups, exactly where a cell is likely to
// straddle more than one hole. The caller creates one tile per returned fragment.
function clipVoronoiToRegion(voronoiPts, regionOuterRing, holeRings) {
  const voronoiRing = toClipRing(voronoiPts);
  const regionRing  = toClipRing(regionOuterRing);

  let result;
  try {
    result = polyClip.intersection([[voronoiRing]], [[regionRing]]);
  } catch (e) {
    return [];
  }
  if (!result || result.length === 0) return [];

  // Keep every non-degenerate intersection fragment (not just the largest). Intersecting two
  // hole-free inputs (the cell, the region's own outer ring -- holes aren't involved yet at this
  // step) can't itself create new holes, but each result element is still treated as
  // [outerRing, ...holes] for robustness rather than assumed bare.
  const fragments = [];
  for (const poly of result) {
    if (!poly.length || poly[0].length < 4) continue; // < 3 unique pts (ring is closed)
    const outerRing = poly[0].slice(0, -1).map(([x, z]) => ({ x, z }));
    const holes = poly.slice(1).filter(r => r.length >= 4).map(r => r.slice(0, -1).map(([x, z]) => ({ x, z })));
    fragments.push({ outerRing, holes });
  }
  if (!fragments.length) return [];

  if (!holeRings || !holeRings.length) {
    return fragments.map(f => ({ outerRing: f.outerRing, holeRings: f.holes }));
  }

  // Bulk-subtract ALL region holes from ALL fragments in ONE call -- same rationale as above,
  // extended to multiple subject fragments at once (the library's own multi-polygon subject
  // support handles attributing each hole to whichever fragment(s) it actually intersects).
  let diffResult;
  try {
    diffResult = polyClip.difference(
      fragments.map(f => [toClipRing(f.outerRing), ...f.holes.map(toClipRing)]),
      holeRings.map(h => [toClipRing(h)]),
    );
  } catch (e) { diffResult = null; }
  if (!diffResult || !diffResult.length) return [];

  const out = [];
  for (const poly of diffResult) {
    if (!poly.length || poly[0].length < 4) continue;
    const outerRing = poly[0].slice(0, -1).map(([x, z]) => ({ x, z }));
    const holes = poly.slice(1).filter(r => r.length >= 4).map(r => r.slice(0, -1).map(([x, z]) => ({ x, z })));
    out.push({ outerRing, holeRings: holes });
  }
  return out;
}

module.exports = {
  mulberry32,
  hashStringToSeed,
  clipHalfPlane,
  voronoiCell,
  generateSeeds,
  generateAnchoredSeeds,
  toClipRing,
  clipVoronoiToRegion,
};
