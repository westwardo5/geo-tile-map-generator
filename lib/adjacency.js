// lib/adjacency.js — tile-level neighbor graph (gameplay) and region-outline-derived border-mesh
// line geometry (rendering). Two different graphs built from two different inputs; see each
// function's own header for why they're kept separate.

"use strict";

const { unionRegionParts } = require("./region-union");

function edgeKey(ax, az, bx, bz) {
  // Canonical key: lower-coordinate point first, rounded to 3 decimals
  const s = (v) => v.toFixed(3);
  const pa = s(ax) + "," + s(az);
  const pb = s(bx) + "," + s(bz);
  return pa < pb ? pa + "|" + pb : pb + "|" + pa;
}

// Map from edge key → { ax,az,bx,bz, tileIds:[...] }. Hashes BOTH a tile's outer ring and any
// hole rings it carries (_holeRings) -- a hole in a sea tile (e.g. Sicily's boundary, cut out of
// a Mediterranean Sea cell) IS the real coastline shared with the land tile sitting inside it, so
// its edges must register too or that land<->sea adjacency (and coastal detection) never fires
// despite the tiles genuinely touching there. Shared by computeAdjacency (tile-level neighbor
// graph) and buildProvinceBorderEdges (intra-region border-mesh seams) -- both need the exact
// same exact-vertex-match edge hashing over the same tile polygons, just grouped differently.
function buildTileEdgeMap(tiles) {
  const edgeToTiles = new Map();
  for (const tile of tiles) {
    const rings = tile._holeRings && tile._holeRings.length ? [tile._polygon, ...tile._holeRings] : [tile._polygon];
    for (const poly of rings) {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i+1) % poly.length];
        const key = edgeKey(a.x, a.z, b.x, b.z);
        let e = edgeToTiles.get(key);
        if (!e) { e = { ax: a.x, az: a.z, bx: b.x, bz: b.z, tileIds: [] }; edgeToTiles.set(key, e); }
        e.tileIds.push(tile.id);
      }
    }
  }
  return edgeToTiles;
}

function computeAdjacency(tiles) {
  // Builds the TILE-level neighbor graph only (gameplay: movement, coastal detection, sea
  // connectivity). Border-MESH line geometry is no longer derived from this -- see
  // buildRegionOutlineBorderEdges below, which sources border lines from each region's own
  // dissolved outline (built well before Voronoi tiling) instead of reconstructing them from
  // tile-to-tile edge matching. That reconstruction was the root cause of a whole class of
  // border-mesh dashing bugs (Voronoi seams fragmenting one side of a shared edge into pieces
  // that never exactly match the other side) -- sourcing from pre-tiling region outlines instead
  // sidesteps the problem entirely rather than patching around each new fragmentation case.
  const edgeToTiles = buildTileEdgeMap(tiles);

  const neighbors = {};
  for (const tile of tiles) neighbors[tile.id] = new Set();
  let threeWayEdgeCount = 0;

  for (const { tileIds } of edgeToTiles.values()) {
    if (tileIds.length < 2) continue; // a true outer-boundary edge -- only one tile ever claims it

    // Register EVERY pairwise neighbor relationship among the tiles sharing this edge, not just
    // when exactly 2 share it (the old `=== 2` check silently dropped anything else). Confirmed
    // live: a dissolved/concatenated region's own sub-parts can retrace a shared internal
    // boundary that ALSO happens to be a real coastline (Northern Ireland's dissolve-merged
    // admin-1 divisions duplicate coastline segments already touching a sea tile), producing a
    // 3-tile edge bucket -- silently dropping it left every one of those tiles with zero of its
    // real neighbors on that side, breaking coastal detection for otherwise-correct geometry.
    if (tileIds.length > 2) threeWayEdgeCount++;
    for (let i = 0; i < tileIds.length; i++) {
      for (let j = i + 1; j < tileIds.length; j++) {
        const a = tileIds[i], b = tileIds[j];
        neighbors[a].add(b);
        neighbors[b].add(a);
      }
    }
  }
  if (threeWayEdgeCount > 0) {
    console.log(`computeAdjacency: ${threeWayEdgeCount} edge(s) shared by 3+ tiles (now correctly all-paired, not dropped)`);
  }

  return { neighbors };
}

// Province-level border-mesh line geometry: an edge shared by 2+ tiles that all belong to the
// SAME regionId -- the exact complement of buildRegionOutlineBorderEdges below (2+ DIFFERENT
// regionIds). These two edge sets are disjoint by construction (an edge is either single-owner,
// same-region-multi-tile, or cross-region -- never more than one of those), so rendering both as
// separate border-mesh passes can never double-draw or z-fight at a shared vertex. Sourced from
// the tiles' own raw (pre-simplification) polygons via the exact same buildTileEdgeMap
// computeAdjacency already uses -- these are the real, final post-Voronoi tile shapes, so exact
// vertex matching just works, same guarantee computeAdjacency already relies on.
function buildProvinceBorderEdges(tiles) {
  const edgeToTiles = buildTileEdgeMap(tiles);
  const tileById = new Map();
  for (const tile of tiles) tileById.set(tile.id, tile);

  const edges = [];
  for (const { ax, az, bx, bz, tileIds } of edgeToTiles.values()) {
    if (tileIds.length < 2) continue; // true outer boundary -- not an internal seam
    let regionId = null, sameRegion = true;
    for (const tileId of tileIds) {
      const rid = tileById.get(tileId)?.regionId;
      if (regionId === null) regionId = rid;
      else if (rid !== regionId) { sameRegion = false; break; }
    }
    if (sameRegion) edges.push({ ax, az, bx, bz });
  }
  return edges;
}

// Border-mesh line geometry, sourced from each region's own dissolved outline (regionParts,
// built pre-tiling) rather than reconstructed from tile adjacency -- see computeAdjacency's
// header comment for why. A border edge is simply any edge shared (exact vertex match) by two
// DIFFERENT regions' dissolved outlines: no chain/corridor matching needed (this geometry was
// never split by a Voronoi seam, so genuinely-shared borders are vertex-exact by construction),
// and no bbox-clip special-casing needed (a single-owner edge -- whether a true coastline facing
// unnamed water, or an artificial bbox-clip seam -- is naturally excluded by requiring 2+
// distinct regionIds, matching this project's existing shipped behavior for both cases).
//
// seamToleranceKm/metersPerUnit: only meaningful for the sea-vs-sea seam-tolerance fallback below
// (defaults preserve the pipeline's original behavior: 50km tolerance, no-op if metersPerUnit is
// omitted since SEAM_TOL would be Infinity-safe-guarded by the isSea-only scoping anyway callers
// should always pass metersPerUnit when any seaData scenario is in play).
function buildRegionOutlineBorderEdges(regionParts, seamToleranceKm, metersPerUnit) {
  const regionIsSea = new Map();
  for (const part of regionParts) {
    if (part.isSea) regionIsSea.set(part.id, true);
  }

  // dissolveSmallRegions (see its own header comment) merges multiple original admin-1 features
  // into one region by CONCATENATING their polygons into a MultiPolygon, not geometrically
  // unioning them -- so two regionParts sharing an id can be genuinely touching, with the shared
  // internal edge still present in each part's own outline. unionRegionParts (lib/region-union.js)
  // bulk-unions every region's own parts in ONE polyClip.union call so a touching pair collapses
  // into one seamless outline (removing the phantom internal edge) while genuinely disjoint
  // islands/exclaves stay separate. build_geo_tiles.js's tiling loop now calls this same helper
  // before tiling too (see that call site's own comment) -- calling it again here is a cheap,
  // idempotent no-op once tiles arrive pre-unioned; kept for this function's own standalone
  // correctness (border derivation can be called independently of the tiling loop).
  const unionedParts = unionRegionParts(regionParts);
  const dissolvedByRegion = new Map(); // regionId -> [{outerRing, holeRings}, ...]
  for (const part of unionedParts) {
    if (!dissolvedByRegion.has(part.id)) dissolvedByRegion.set(part.id, []);
    dissolvedByRegion.get(part.id).push({ outerRing: part.outerRing, holeRings: part.holeRings || [] });
  }

  const edgeToRegions = new Map();
  for (const [regionId, shapes] of dissolvedByRegion) {
    for (const shape of shapes) {
      const rings = shape.holeRings.length ? [shape.outerRing, ...shape.holeRings] : [shape.outerRing];
      for (const ring of rings) {
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i], b = ring[(i + 1) % ring.length];
          const key = edgeKey(a.x, a.z, b.x, b.z);
          let e = edgeToRegions.get(key);
          if (!e) { e = { ax: a.x, az: a.z, bx: b.x, bz: b.z, regionIds: new Set() }; edgeToRegions.set(key, e); }
          e.regionIds.add(regionId);
        }
      }
    }
  }

  const borderEdges = [];
  const unmatched = [];
  for (const e of edgeToRegions.values()) {
    if (e.regionIds.size >= 2) { borderEdges.push({ ax: e.ax, az: e.az, bx: e.bx, bz: e.bz }); continue; }
    const len = Math.hypot(e.bx - e.ax, e.bz - e.az);
    if (len < 1e-6) continue; // degenerate
    const [regionId] = e.regionIds;
    unmatched.push({ ax: e.ax, az: e.az, bx: e.bx, bz: e.bz, len, regionId, isSea: !!regionIsSea.get(regionId), resolved: false });
  }

  // Seam-tolerance fallback: two DIFFERENT regions' own independently-derived shapes (unlike
  // land-sea, where the land-subtraction step in deriveSeaRegionParts guarantees an exact shared
  // edge) can each trace a shared boundary with slightly different vertices -- confirmed live at
  // the North Atlantic Ocean / Norwegian Sea seam: even after buffering closed a ~440km source-
  // data gap down to a few units, the two sides' edges never landed on identical vertices, so
  // exact matching found nothing there despite the water fill itself being visually continuous.
  // Snap a pair of unmatched edges from different regions together when they're close, near-
  // parallel, and reasonably overlapping -- a bounded, single-pass version of this session's
  // earlier (and since-removed) corridor-chain-matching technique, scoped only to edges exact
  // matching already failed on (the common coastline case doesn't need this at all).
  //
  // SCOPED TO SEA-VS-SEA ONLY (both edges' owning regions isSea): land-land and land-sea borders
  // already exact-match reliably (confirmed live across multiple scenarios/coordinates this
  // session) -- this fallback exists specifically for the independently-derived-sea-shape case.
  // Confirmed live this matters: an early un-scoped version, tested against nyc_community.json
  // (metersPerUnit: 200, vs. this scenario's 8000), "recovered" 15,563 of 23,563 total edges
  // (66%) -- a flat SEAM_TOL in world units means wildly different real-world distances per
  // scenario (6 units = 48km here, but 1.2km for NYC's city-block-scale data), which was almost
  // certainly snapping together unrelated nearby edges rather than closing genuine seam gaps.
  // Restricting to sea-vs-sea makes this a correct no-op for every scenario with no seaData
  // (nyc_community/budapest/world_countries all have zero sea tiles) while still fixing the
  // scenario it was built for.
  const SEAM_TOL_KM = seamToleranceKm ?? 50;
  const SEAM_TOL = SEAM_TOL_KM * 1000 / (metersPerUnit || 1); // comfortably above the measured NAO/Norwegian-Sea residual gap
  const CELL = 4;
  const grid = new Map();
  const cellsFor = (minX, maxX, minZ, maxZ) => {
    const cells = [];
    const x0 = Math.floor(minX / CELL), x1 = Math.floor(maxX / CELL);
    const z0 = Math.floor(minZ / CELL), z1 = Math.floor(maxZ / CELL);
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) cells.push(x + "," + z);
    return cells;
  };
  for (const e of unmatched) {
    if (!e.isSea) continue; // sea-vs-sea only -- makes this whole pass a no-op for land-only scenarios
    for (const ck of cellsFor(
      Math.min(e.ax, e.bx) - SEAM_TOL, Math.max(e.ax, e.bx) + SEAM_TOL,
      Math.min(e.az, e.bz) - SEAM_TOL, Math.max(e.az, e.bz) + SEAM_TOL)) {
      if (!grid.has(ck)) grid.set(ck, []);
      grid.get(ck).push(e);
    }
  }

  let seamRecoveredCount = 0;
  const ordered = unmatched.slice().sort((a, b) => b.len - a.len);
  for (const e of ordered) {
    if (e.resolved || !e.isSea) continue; // sea-vs-sea only, see rationale above
    const ux = (e.bx - e.ax) / e.len, uz = (e.bz - e.az) / e.len;
    const em = { x: (e.ax + e.bx) / 2, z: (e.az + e.bz) / 2 };
    const seen = new Set();
    let best = null;
    for (const ck of cellsFor(
      Math.min(e.ax, e.bx) - SEAM_TOL, Math.max(e.ax, e.bx) + SEAM_TOL,
      Math.min(e.az, e.bz) - SEAM_TOL, Math.max(e.az, e.bz) + SEAM_TOL)) {
      const bucket = grid.get(ck);
      if (!bucket) continue;
      for (const f of bucket) {
        if (f === e || f.resolved || !f.isSea || f.regionId === e.regionId || seen.has(f)) continue;
        seen.add(f);
        const fux = (f.bx - f.ax) / f.len, fuz = (f.bz - f.az) / f.len;
        if (Math.abs(ux * fux + uz * fuz) < 0.9) continue; // not near-parallel (or anti-parallel)
        const fm = { x: (f.ax + f.bx) / 2, z: (f.az + f.bz) / 2 };
        const d = Math.hypot(em.x - fm.x, em.z - fm.z);
        if (d > SEAM_TOL) continue;
        if (!best || d < best.d) best = { f, d };
      }
    }
    if (best) {
      borderEdges.push({ ax: e.ax, az: e.az, bx: e.bx, bz: e.bz });
      e.resolved = true;
      best.f.resolved = true;
      seamRecoveredCount++;
    }
  }
  if (seamRecoveredCount > 0) {
    console.log(`buildRegionOutlineBorderEdges: ${seamRecoveredCount} edge(s) recovered via seam-tolerance fallback (independently-derived region-region seams)`);
  }

  return borderEdges;
}

// Region-level (pre-tiling) shared-border LENGTH per neighbor, keyed by region id, summed
// across every part belonging to that id (so a multi-part region -- e.g. a real byRegion group
// still holding several un-unioned member parts -- is treated as one unit automatically, not
// per-part). Distinct from buildRegionOutlineBorderEdges (border-mesh line geometry, boolean
// "2+ regions touch here") and buildTileEdgeMap (tile-level, post-tiling) -- this one answers
// "how much border does region A actually share with region B", used by build_geo_tiles.js's
// Stage 0 region-tier fixes: Cause 1's orphan-to-real-sibling reassignment (reassign to whichever
// real neighbor shares the LONGEST border) and, as a fallback only, Cause 2's rare sliver-cluster
// guard. Same exact-vertex-match `edgeKey` technique as every other edge map in this file.
function computeRegionAdjacencyWeights(regionParts) {
  const edgeToIds = new Map();
  for (const part of regionParts) {
    const rings = (part.holeRings && part.holeRings.length) ? [part.outerRing, ...part.holeRings] : [part.outerRing];
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        const key = edgeKey(a.x, a.z, b.x, b.z);
        let e = edgeToIds.get(key);
        if (!e) { e = { ax: a.x, az: a.z, bx: b.x, bz: b.z, ids: new Set() }; edgeToIds.set(key, e); }
        e.ids.add(part.id);
      }
    }
  }

  const weights = new Map(); // id -> Map<neighborId, totalSharedLength>
  for (const e of edgeToIds.values()) {
    if (e.ids.size < 2) continue; // outer boundary -- no neighbor on the other side
    const len = Math.hypot(e.bx - e.ax, e.bz - e.az);
    for (const id of e.ids) {
      for (const other of e.ids) {
        if (other === id) continue;
        if (!weights.has(id)) weights.set(id, new Map());
        const m = weights.get(id);
        m.set(other, (m.get(other) || 0) + len);
      }
    }
  }
  return weights;
}

module.exports = {
  edgeKey,
  buildTileEdgeMap,
  computeAdjacency,
  buildProvinceBorderEdges,
  buildRegionOutlineBorderEdges,
  computeRegionAdjacencyWeights,
};
