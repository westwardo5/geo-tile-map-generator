// lib/sea-regions.js — named-sea derivation (land-subtracted marine polygons) and the
// fixed-rectangle mesh-clip helper, both built on the shared polygon-clip/geometry primitives.

"use strict";

const polyClip = require("polygon-clipping");
const { polygonArea2D, ringBbox, bboxClipFeatures, expandPolygon } = require("./geometry");
const { toClipRing } = require("./voronoi");
const { projectFeature } = require("./projection");

// ---- Sea regions (named seas derived from land-subtracted marine polygons) ---------------
//
// Land region polygons already ARE the precise coastline (admin boundaries stop exactly at
// real coasts), so deriving sea polygons via polyClip.difference directly against the land
// polygons already in hand guarantees vertex-exact shared edges with land tiles -- this is
// what lets computeAdjacency's exact-edge-key matching (below) detect land<->sea adjacency
// with zero changes to that function. No separate land-mask dataset is fetched.

// Runs a polygon-clipping op (intersection/difference) between the MultiPolygon formed by every
// {outerRing, holeRings} part in `subjectParts` (may already be several disjoint pieces) and the
// MultiPolygon formed by every ring in `otherRings`, in ONE bulk call -- keeping EVERY resulting
// disjoint part (clipVoronoiToRegion, in lib/voronoi.js, keeps every fragment too, for the same
// reason: sea derivation and Voronoi tiling both want every real fragment of water, not just the
// largest).
//
// polygon-clipping's own API takes "one or more" clip geoms per call (`difference(subject,
// ...clips)`) specifically so a caller does ONE pass over many polygons rather than looping the
// op once per other-polygon. Looping (an earlier version of this function did exactly that --
// once per land region part, ~1600 times, each pass re-processing an already-fragmenting
// subject) measured multiple minutes and 600MB+ RSS before being killed; the library's own docs
// call out repeated-op sweepline blowups as the standard failure mode this shape invites. A
// single bulk call is the intended usage and was confirmed fast in the fixed version.
//
// MUST preserve hole rings, not flatten them into the output as if they were standalone
// polygons. Each element of a polygon-clipping result is [outerRing, ...holeRings] (confirmed
// via a minimal reproduction: a trivial "10x10 square minus a centered 2x2 square" call returns
// exactly this shape, hole wound in reverse per the library's documented convention). An earlier
// version of this function flattened every ring -- outer AND hole -- into one flat list, so
// subtracting an island fully surrounded by a sea polygon (a hole, not a separate shape) pushed
// the island's own boundary as if it were its own little "water" polygon: a phantom water tile
// shaped exactly like the excluded island, sitting directly on top of it. Confirmed live via
// point-in-polygon testing: Sicily/Sardinia (large, non-trivial interior holes in "Mediterranean
// Sea" et al) showed hundreds of their own land vertices testing as "inside" the resulting
// water polygon, and the merged tile mesh rendered a chaotic triangulation "starburst" over
// them. Returning {outerRing, holeRings} per part instead lets the result drop straight into
// the same seed-generation/Voronoi tiling loop land regions already use (which already supports
// holes -- see generateSeeds/clipVoronoiToRegion), so no other code needed to change.
function clipOpAllParts(op, subjectParts, otherRings) {
  if (!otherRings.length) return subjectParts;
  const subject = subjectParts.map(p => [toClipRing(p.outerRing), ...(p.holeRings || []).map(toClipRing)]);
  const others  = otherRings.map(r => [toClipRing(r)]); // MultiPolygon: one hole-free Polygon per ring
  let result;
  try { result = op(subject, others); }
  catch (e) { return []; }
  if (!result) return [];
  const out = [];
  for (const poly of result) {
    if (!poly.length || poly[0].length < 4) continue; // degenerate/empty outer ring
    const outerRing = poly[0].slice(0, -1).map(([x, z]) => ({ x, z }));
    const holeRings = poly.slice(1)
      .filter(r => r.length >= 4)
      .map(r => r.slice(0, -1).map(([x, z]) => ({ x, z })));
    out.push({ outerRing, holeRings });
  }
  return out;
}

// Clips an array of {outerRing, holeRings, bb?, ...} parts to a fixed world-space rectangle,
// dropping/truncating whatever falls outside instead of the bboxClip-style "keep the whole part
// if any of it overlaps" -- for a country/sea whose REAL data legitimately reaches far outside
// the map's gameplay-relevant area (Russia's Far East, Saudi Arabia's interior, the Red Sea
// leaking in from a bbox widened for Libya/Egypt, the North Atlantic Ocean broad-tile's open-
// water reach), unlike bboxClipFeatures this is meant to truncate real content precisely at the
// line, not just decide keep-whole-or-drop-whole. Any extra fields on each part (id, name, isSea,
// etc.) are preserved via spread; a part that splits into multiple disjoint fragments gets a
// "_mc<N>" partIdx suffix per fragment (mirrors clipVoronoiToRegion's own multi-fragment pattern)
// so downstream tile-id generation stays unique. Parts already fully inside skip the actual
// polygon-clip call entirely (bbox fast path) -- this runs over every land/sea region part, so
// only the (rare) boundary-straddling ones pay the polyClip cost.
function clipPartsToRect(parts, bounds) {
  if (!bounds) return parts;
  const clipRectRing = [
    { x: bounds.minX, z: bounds.minZ }, { x: bounds.maxX, z: bounds.minZ },
    { x: bounds.maxX, z: bounds.maxZ }, { x: bounds.minX, z: bounds.maxZ },
  ];
  const MIN_FRAGMENT_AREA = 1e-4; // drop razor-thin slivers left over from a clip along the edge
  const out = [];
  for (const part of parts) {
    const bb = part.bb || ringBbox(part.outerRing);
    if (bb.minX >= bounds.minX && bb.maxX <= bounds.maxX &&
        bb.minZ >= bounds.minZ && bb.maxZ <= bounds.maxZ) {
      out.push(part); // fully inside already
      continue;
    }
    const clipped = clipOpAllParts(polyClip.intersection, [part], [clipRectRing]);
    let fragIdx = 0;
    for (const c of clipped) {
      const area = polygonArea2D(c.outerRing.map(p => [p.x, p.z]));
      if (area < MIN_FRAGMENT_AREA) continue;
      out.push({
        ...part,
        outerRing: c.outerRing,
        holeRings: c.holeRings,
        bb: ringBbox(c.outerRing),
        partIdx: fragIdx === 0 ? part.partIdx : (part.partIdx + "_mc" + fragIdx),
      });
      fragIdx++;
    }
  }
  return out;
}

// Fetches, bbox-clips, and derives named sea region "parts" (same {id, name, outerRing,
// holeRings, bb, partIdx, isSea} shape as land's regionParts, so they drop into the exact
// same seed-generation/Voronoi tiling loop in main() unchanged) by subtracting land + already-
// claimed sea area from each named marine polygon (Natural Earth
// ne_10m_geography_marine_polys.geojson), processed most-specific-first (scalerank descending
// -- e.g. "North Sea" before the "North Atlantic Ocean" that would otherwise swallow the same
// water under a much less locally-meaningful name). Returns [] if config.seaData is absent
// (old scenarios unaffected). Marine polygons' own holeRings are ignored deliberately -- any
// real island is already excluded by the land-subtraction step below, using the same land
// dataset the game's own land tiles come from, so re-deriving it from an independent dataset
// would be redundant.
// excludedLandParts (optional): real land the pipeline chose not to tile (Russia/Turkey/North
// Africa's off-map portions, plus the admin-0 microstate fill -- see build_geo_tiles.js's
// excludedLandFeatures). MUST also be subtracted here, not just left for the visual unmapped-land
// fill to silently draw over: sea derivation previously only ever subtracted TILED land, so a
// named sea's water shape extended uncarved underneath every excluded country -- invisible day to
// day (the unmapped fill draws on top, at a higher Y), but it meant there was no real shared edge
// between "sea" and "unmapped land" for buildRegionOutlineBorderEdges to key off of, leaving the
// coastline of every excluded country (and the coastal microstates, Monaco specifically) with no
// border line at all where it meets open water. Subtracting excludedLandParts here the same way
// landRegionParts already is fixes both: the sea polygon is now vertex-exact against the unmapped
// land's own boundary, giving the border-mesh technique a real edge to find.
async function deriveSeaRegionParts(landRegionParts, projFn, origin, config, metersPerUnit, excludedLandParts) {
  if (!config.seaData || !config.seaData.marineUrl) return [];

  const allLandLikeParts = excludedLandParts && excludedLandParts.length
    ? landRegionParts.concat(excludedLandParts)
    : landRegionParts;

  // Natural Earth's marine-polygon theme (config.seaData.marineUrl) is a generalized, label-
  // oriented dataset -- confirmed live: along the Basque coast its vertices sit 11-24km apart,
  // versus ~2km for Natural Earth's own dedicated coastline data. Wherever its coarse edge cuts
  // across a bay/inlet narrower than that spacing, the water shape derived below (marine minus
  // land) falls short of the true coastline -- a real, measured ~3-6km gap (region_sea_bay_of_
  // biscay's nearest tile sat 0.37-0.73 world units / ~3-6km short at this scenario's 8000 m/
  // unit), visible in the unnamed 3D game engine used for validation as the ground plane showing
  // through between land and water fill; other renderers may present the gap differently.
  // Fixed by buffering each marine polygon outward (inland) via the SAME miter-offset technique
  // expandPolygon already uses for tile-seam closing, just at real-world scale instead of
  // EXPAND_M's ~200m -- generous enough to guarantee the buffered shape reaches past every real
  // bay before the land-subtraction step below (unchanged) carves the actual coastline. That
  // land-subtraction is what determines the final coastal edge in both the old and new code, and
  // it's already vertex-exact against this project's own admin-1 land polygons (required for
  // buildRegionOutlineBorderEdges's exact-match border lines to work) -- buffering the input
  // shape wider doesn't change that; it only ensures the buffered polygon never runs out before
  // reaching the true coast, wherever the source marine polygon's own edge was too coarse to.
  // 8km: comfortably above the measured Bay of Biscay gap (3-6km), but far below a magnitude
  // that risks self-intersecting narrow named water bodies -- fjords in particular (Vestfjorden
  // et al in this scenario) are genuinely only a few km wide in real life, so an outward buffer
  // approaching or exceeding half that width inverts the polygon. Confirmed live: an initial
  // 40km default produced small but real degenerate sliver tiles (elongation ratios 12-14, areas
  // 0.3-2.0 units) in region_sea_vestfjorden specifically, visible in that engine as a stray
  // triangular wedge sitting in open water near the Norwegian coast.
  //
  // Tried, then REVERTED, raising this to 16km (2026-08-03): a live dense-grid coverage scan
  // found 8km left a
  // real 2D gap around the Lofoten/Nordland archipelago (335 -> 54 uncovered points at 16km, an
  // 84% reduction, with no degenerate-triangle/multi-tile-edge warnings in that specific check).
  // But a capture in the unnamed 3D game engine used for validation at 16km showed a worse visual
  // result than the numeric check caught: the border mesh along Lofoten's coastline became a dense,
  // chaotic tangle of jagged black lines. Other renderers may present this geometry differently.
  // The larger buffer measurably changes fragmented-island sea geometry, multiplying real (but
  // smaller/more numerous) land/sea boundary edges across the archipelago, and
  // buildRegionOutlineBorderEdges draws every one of them. The gap-closure benefit did not
  // outweigh that renderer-specific regression. Reverted to 8km as the DEFAULT; 16km (or
  // any other value) remains available as an explicit config.seaData.coastalBufferKm override for
  // a scenario that has verified the tradeoff is acceptable for its own use, but is deliberately
  // no longer the shipped default. See Limitations.md for the remaining coverage gap.
  const COASTAL_BUFFER_KM = config.seaData.coastalBufferKm ?? 8;
  const COASTAL_BUFFER_UNITS = COASTAL_BUFFER_KM * 1000 / metersPerUnit;
  console.log(`Sea coastal buffer: ${COASTAL_BUFFER_KM}km (${COASTAL_BUFFER_UNITS.toFixed(3)} units) -- ` +
    `closes gaps from the marine-polygon dataset's coarser-than-coastline resolution`);

  // Broad-ocean features (scalerank 0, e.g. "North Atlantic Ocean") are generalized far more
  // aggressively than named seas -- confirmed live: North Atlantic Ocean's own source vertices
  // average 18km apart but include segments up to 6,220km (vs Norwegian Sea's 15km average /
  // 949km max), and a ~440km-long segment sat right where it borders Norwegian Sea in this
  // scenario, leaving a real missing border line at that seam under exact-match border matching.
  // TRIED a much larger buffer (150km) for broad-ocean parts specifically to close it -- this DID
  // fix the missing border line, but confirmed live it introduced a real, worse regression: a
  // small but genuine FILL gap (ground plane showing through) between North Atlantic Ocean and
  // Norwegian Sea's tile meshes at that same seam, absent before this buffer was added. Root
  // cause (not fully chased down): a 150km outward buffer on such a large, complex, many-vertex
  // marine polygon likely creates topology the subsequent bulk polyClip.difference chain (land +
  // every already-claimed sea ring) doesn't resolve perfectly. Reverted -- ground showing through
  // is a worse visual defect than one missing border line in a remote open-ocean area; the
  // border-line seam-tolerance fallback in buildRegionOutlineBorderEdges (below) still helps for
  // smaller sea-sea mismatches, just not this ~440km-scale one.

  console.log("Fetching marine polygons from", config.seaData.marineUrl);
  const res = await fetch(config.seaData.marineUrl);
  if (!res.ok) throw new Error("HTTP " + res.status + " fetching marine polygons");
  const marineGeojson = await res.json();
  let marineFeatures = marineGeojson.features || [];
  console.log("Marine features loaded:", marineFeatures.length);

  marineFeatures = bboxClipFeatures(marineFeatures, config.bboxClip, "sea");

  // Bound every marine polygon to the scenario's own mapped extent before any other clipping --
  // without this, a global ocean polygon (e.g. "North Atlantic Ocean", thousands of vertices
  // spanning the whole basin) that merely brushes the bbox gets processed at full planet scale
  // in every later step.
  //
  // Deliberately NOT built from config.bboxClip's raw lon/lat rectangle (an earlier version did
  // this and broke near-edge islands, e.g. Cyprus at ~lon 34, close to this scenario's maxLon:
  // 42): bboxClipFeatures only drops LAND parts whose full extent lies entirely outside that
  // rectangle -- a kept part's true shape is never trimmed to it, so land can (and does) extend
  // right up to or past the nominal edge. Hard-clipping sea to that same exact rectangle then
  // cuts away real surrounding water right where an edge island needs it most, leaving land with
  // no adjacent sea tiles there. Instead, derive the clip rectangle as the UNION of two
  // candidates, taking whichever is bigger in each direction:
  //  (a) the REALIZED land extent (landRegionParts' own bboxes, already in local unit space)
  //      plus a margin -- guarantees a superset of everywhere land actually ended up (fixes the
  //      Cyprus case: an edge island always gets a surrounding-sea buffer regardless of the
  //      nominal scenario bbox).
  //  (b) config.bboxClip itself, projected to local units -- the scenario author's own intended
  //      extent. Using ONLY (a) regressed a separate, real requirement: excludeCountries'
  //      landmasses (Russia, North Africa, Turkey, etc. in this scenario) have NO land tiles at
  //      all, so they contribute nothing to the realized land bbox -- confirmed via a rendered
  //      capture that Russia's excluded strip (which happens to sit close to surviving
  //      Baltic/Polish land, so (a) alone still covered it) rendered as a real, recognizable
  //      "open water" fill-in, while North Africa's excluded strip (further from any surviving
  //      land, outside (a) alone) fell entirely outside the clip and showed only the flat
  //      ground-plane fallback -- an inconsistent, surprising result the scenario's own bbox was
  //      never supposed to produce (both areas are equally "excluded, off-map, still worth an
  //      open-water fill").
  let bboxRing = null;
  {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const lp of landRegionParts) {
      if (lp.bb.minX < minX) minX = lp.bb.minX; if (lp.bb.maxX > maxX) maxX = lp.bb.maxX;
      if (lp.bb.minZ < minZ) minZ = lp.bb.minZ; if (lp.bb.maxZ > maxZ) maxZ = lp.bb.maxZ;
    }
    if (isFinite(minX)) {
      const margin = config.seaData.seaBboxMarginUnits != null ? config.seaData.seaBboxMarginUnits
        : Math.max(30, (maxX - minX) * 0.05, (maxZ - minZ) * 0.05);
      minX -= margin; maxX += margin; minZ -= margin; maxZ += margin;
    }
    if (config.bboxClip) {
      const b = config.bboxClip;
      // Sample each edge densely (not just the 4 corners) before projecting: under an azimuthal
      // projection (EPSG:3035), a straight lat/lon edge projects to a CURVED line whose true
      // extremum can fall mid-edge rather than at a corner -- confirmed live: the south edge's
      // true southernmost world-Z point lands near the map's central longitude (around Sicily),
      // which sits almost exactly between Libya and Egypt, so a corners-only sample undershot the
      // real southward reach there specifically, leaving the Mediterranean sea clip stopping
      // short of those two countries' coastlines while Morocco/Algeria (near an actual sampled
      // corner, lon -25) were unaffected.
      const ring = [];
      const addEdge = (lon0, lat0, lon1, lat1) => {
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs(lon1 - lon0), Math.abs(lat1 - lat0)) / 2));
        for (let i = 0; i < steps; i++) {
          const t = i / steps;
          ring.push([lon0 + (lon1 - lon0) * t, lat0 + (lat1 - lat0) * t]);
        }
      };
      addEdge(b.minLon, b.minLat, b.maxLon, b.minLat); // south edge
      addEdge(b.maxLon, b.minLat, b.maxLon, b.maxLat); // east edge
      addEdge(b.maxLon, b.maxLat, b.minLon, b.maxLat); // north edge
      addEdge(b.minLon, b.maxLat, b.minLon, b.minLat); // west edge
      ring.push([b.minLon, b.minLat]); // close ring
      const bboxFeature = { type: "Feature", geometry: { type: "Polygon", coordinates: [ring] } };
      const configParts = projectFeature(bboxFeature, projFn, origin, metersPerUnit);
      if (configParts && configParts[0]) {
        const cb = ringBbox(configParts[0].outerRing);
        if (cb.minX < minX) minX = cb.minX; if (cb.maxX > maxX) maxX = cb.maxX;
        if (cb.minZ < minZ) minZ = cb.minZ; if (cb.maxZ > maxZ) maxZ = cb.maxZ;
      }
    }
    if (isFinite(minX) && isFinite(maxX)) {
      bboxRing = [
        { x: minX, z: minZ }, { x: maxX, z: minZ },
        { x: maxX, z: maxZ }, { x: minX, z: maxZ },
      ];
    }
  }

  // Most-specific-first: Natural Earth's marine polys are hierarchical by scalerank (oceans
  // are scalerank 0; seas/gulfs/straits/fjords are higher) -- process high scalerank first so
  // e.g. "North Sea" (scalerank 2) claims its water before "North Atlantic Ocean" (scalerank
  // 0) would otherwise swallow the same area.
  marineFeatures = marineFeatures.slice().sort((a, b) =>
    ((b.properties && b.properties.scalerank) || 0) - ((a.properties && a.properties.scalerank) || 0));

  const minArea = config.seaData.minSeaRegionAreaUnits || 0;
  const seenSeaIds = new Set();
  const seaParts = [];        // regionParts-shaped output, fed into main()'s tiling loop
  const claimedSeaRings = []; // every accepted water ring so far, subtracted from later features

  for (const f of marineFeatures) {
    const props = f.properties || {};
    const rawName = String(props.name || props.label || props.ne_id || "").trim();
    if (!rawName) continue;

    const parts = projectFeature(f, projFn, origin, metersPerUnit);
    if (!parts || parts.length === 0) continue;

    let safeId = "region_sea_" + rawName.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    if (seenSeaIds.has(safeId)) {
      let n = 2;
      while (seenSeaIds.has(safeId + "_" + n)) n++;
      safeId = safeId + "_" + n;
    }
    seenSeaIds.add(safeId);

    let partIdx = 0;
    for (const part of parts) {
      // Buffer this part's outer ring outward (see COASTAL_BUFFER_KM above) before it enters any
      // clip operation, so the water shape derived from it reaches past every real bay/inlet the
      // source marine polygon's own coarse edge might cut across. Holes are dropped here (same as
      // this function's existing marine-holeRings-ignored policy) -- any real island is already
      // excluded by the land-subtraction step below, using the precise admin-1 dataset.
      const bufferedPart = { outerRing: expandPolygon(part.outerRing, COASTAL_BUFFER_UNITS), holeRings: [] };
      let waterParts = bboxRing ? clipOpAllParts(polyClip.intersection, [bufferedPart], [bboxRing]) : [bufferedPart];

      // Only subtract land parts whose bbox actually overlaps SOME piece of this marine part --
      // a cheap pre-filter, same spirit as the land-vs-land overlap check (Fix 11), avoiding an
      // expensive union/difference against the full ~400+ land part set for every marine
      // feature. MUST use the union bbox across every disjoint piece in waterParts, not just
      // waterParts[0] -- an earlier version used only the first piece's bbox, which silently
      // skipped land subtraction for every OTHER piece whenever the bbox-intersection above
      // produced more than one (common once the sea clip rectangle is generous enough to keep a
      // marine polygon largely intact/multi-part -- see the sea-bbox fix above). Confirmed live:
      // this bug alone dropped coastal-land-tile detection from 377 correct tiles to 123, with
      // known-coastal regions (Toscana, Brittany, Northern Ireland) wrongly reporting false.
      let partBb = null;
      for (const wp of waterParts) {
        const b = ringBbox(wp.outerRing);
        if (!partBb) { partBb = b; continue; }
        if (b.minX < partBb.minX) partBb.minX = b.minX;
        if (b.maxX > partBb.maxX) partBb.maxX = b.maxX;
        if (b.minZ < partBb.minZ) partBb.minZ = b.minZ;
        if (b.maxZ > partBb.maxZ) partBb.maxZ = b.maxZ;
      }
      // landRegionParts (tiled) + excludedLandParts (unmapped-fill-only) both need subtracting --
      // a real coastline doesn't care whether the pipeline chose to render the land behind it as
      // a gameplay tile or a flat backdrop.
      const overlappingLand = partBb ? allLandLikeParts.filter(lp => {
        const lb = lp.bb || ringBbox(lp.outerRing);
        return lb.minX < partBb.maxX && lb.maxX > partBb.minX &&
               lb.minZ < partBb.maxZ && lb.maxZ > partBb.minZ;
      }) : [];

      // ONE bulk difference call per subtrahend set (not a loop-per-polygon -- see
      // clipOpAllParts's header comment for why that blew up). Land fully interior to this
      // marine polygon (Sicily inside "Tyrrhenian Sea", say) comes back as a HOLE in the
      // resulting part, not a separate polygon -- clipOpAllParts preserves that.
      waterParts = clipOpAllParts(polyClip.difference, waterParts, overlappingLand.map(lp => lp.outerRing));
      waterParts = clipOpAllParts(polyClip.difference, waterParts, claimedSeaRings);

      for (const wp of waterParts) {
        const area = polygonArea2D(wp.outerRing.map(p => [p.x, p.z]));
        if (area < minArea) continue;
        seaParts.push({
          id: safeId, name: rawName, props: {}, outerRing: wp.outerRing, holeRings: wp.holeRings,
          bb: ringBbox(wp.outerRing), partIdx: partIdx++, isSea: true,
          // Ocean-scale marine features (scalerank 0, e.g. "North Atlantic Ocean") become huge,
          // corridor-shaped, mostly off-map remainders once real coastline is subtracted from
          // them -- fine area-scaled Voronoi tiling of a genuinely corridor-shaped domain always
          // produces elongated slivers, no matter how good the seeding is (confirmed live this
          // session). Named seas/gulfs/straits/fjords (scalerank >= 1) are compact, meaningfully
          // sized, gameplay-relevant water bodies and keep fine tiling; broad oceans get a single
          // coarse tile per part instead (see the main tiling loop's isBroadOcean branch).
          isBroadOcean: (props.scalerank || 0) <= 0,
        });
        claimedSeaRings.push(wp.outerRing); // holes are land, already excluded elsewhere -- no
                                             // need to also "claim" them as sea for later regions
      }
    }
  }
  console.log(`Sea regions derived: ${seenSeaIds.size} named seas, ${seaParts.length} region parts`);

  return seaParts;
}

module.exports = {
  clipOpAllParts,
  clipPartsToRect,
  deriveSeaRegionParts,
};
