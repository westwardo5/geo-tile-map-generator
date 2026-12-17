// lib/terrain-classification.js — dataset-driven terrainType classifier (config.terrainClassification),
// which replaces the static config.terrainRules table when enabled.
//
// Two data sources, both sampled per-tile from a shared grid of points:
//  - NOAA ETOPO 2022 (elevation/relief -> mountain/hills; reuses lib/dem.js's existing
//    loadDemWindow/sampleElevation as-is, already generic and independent of the visual
//    config.demElevation mesh-relief feature).
//  - ESA WorldCover 2021 (10m land cover -> urban/marsh/forest-jungle/desert), NEW here.
//
// WorldCover is NOT one seamless global file like ETOPO -- it's tiled in 3x3-degree
// Cloud-Optimized GeoTIFFs on S3 (confirmed live 2026-08-03 against the real bucket:
// https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/, filenames
// ESA_WorldCover_10m_2021_v200_{N|S}{lat:02d}{E|W}{lon:03d}_Map.tif, lower-left corner of
// each cell). Its 10m NATIVE resolution is ~180x finer than ETOPO's, which is why an earlier
// version of this module avoided a bulk windowed read at native resolution (risking ~1GB+
// decoded per cell) in favor of point-level reads -- but that traded memory safety for a huge
// request count (~16 HTTP round-trips per tile), extrapolating to 30-45 minutes for a
// full-Europe build. Fixed by reading from the file's embedded OVERVIEW PYRAMID instead of the
// base level: confirmed live 2026-08-03 that a real WorldCover COG carries 7 resolution levels
// (36000^2 down to 562^2, each exactly half the previous), and -- critically, checked across 3
// real tiles including a mixed-land and a land/sea-archipelago tile -- the coarsest level's
// pixel values remain clean, valid WorldCover class codes with no averaging/interpolation
// artifacts (the overview was built with class-preserving resampling, not a lossy average).
// Since this pipeline's sample grid spacing (~9-18km) is already far coarser than even the
// coarsest overview level (~594m/px), reading a small overview in ONE bulk request per touched
// cell (same pattern loadDemWindow already uses for ETOPO) loses zero classification-relevant
// precision while cutting total WorldCover requests from ~54,000 (point-level, full Europe) to
// roughly 50-150 (one per touched cell). classifyTile is synchronous again as a result -- all
// I/O happens once in loadTerrainClassificationContext, matching lib/dem.js's own shape.

"use strict";

const GeoTIFF = require("geotiff");
const { loadDemWindow, sampleElevation } = require("./dem");
const { generateInteriorPoints } = require("./mesh-densify");
const { pointInPolygon } = require("./geometry");

const WORLDCOVER_BASE_URL_DEFAULT = "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/";

// ESA WorldCover v200 (2021) class legend, confirmed live against the product's own docs
// (v200/2021/docs/WorldCover_PUM_V2.0.pdf, same bucket) -- mapped to this module's internal
// buckets. Shrubland/grassland/cropland collapse into one "cropGrassland" bucket (none of
// them individually drive a decision-tree branch); snow/ice and moss/lichen collapse into
// "other" (no HOI4-relevant distinction made from them here).
const LANDCOVER_BUCKETS = {
  10: "treeCover",
  20: "cropGrassland",
  30: "cropGrassland",
  40: "cropGrassland",
  50: "builtUp",
  60: "bareSparseVeg",
  70: "other",
  80: "water",
  90: "wetland",
  95: "wetland",
  100: "other",
};

const DEFAULT_THRESHOLDS = {
  urbanBuiltUpFrac: 0.6,
  // Raised 50000 -> 150000 (2026-08-04): the original 50k floor was measured live to be too
  // permissive at this pipeline's typical ~2,500km^2/tile size -- Bavaria and northern Italy
  // spot-checks showed 6/17 and 14/32 tiles classifying "urban" purely because many otherwise-
  // rural tiles at that scale contain at least one real 50k+ regional town (a real GeoNames
  // populated place, not a false positive from the data -- the THRESHOLD was simply too low
  // for what "urban" should mean at this tile granularity). 150000 was selected from a
  // representative range; it has not been exhaustively checked across geographies (see
  // Limitations.md).
  urbanPopulationFloor: 150000,
  mountainElevM: 1500,
  mountainReliefM: 400,
  marshWetlandFrac: 0.55,
  forestTreeCoverFrac: 0.6,
  desertBareFrac: 0.6,
  hillsReliefM: 100,
  hillsElevM: 300,
};

// ---- WorldCover tile addressing -----------------------------------------

function worldCoverTileId(lon, lat) {
  const tileLon = Math.floor(lon / 3) * 3;
  const tileLat = Math.floor(lat / 3) * 3;
  const ns = tileLat >= 0 ? "N" : "S";
  const ew = tileLon >= 0 ? "E" : "W";
  const latStr = String(Math.abs(tileLat)).padStart(2, "0");
  const lonStr = String(Math.abs(tileLon)).padStart(3, "0");
  return `${ns}${latStr}${ew}${lonStr}`;
}

function worldCoverTileIdsForBbox({ minLon, maxLon, minLat, maxLat }) {
  const ids = new Set();
  const lon0 = Math.floor(minLon / 3) * 3;
  const lat0 = Math.floor(minLat / 3) * 3;
  for (let lon = lon0; lon < maxLon; lon += 3) {
    for (let lat = lat0; lat < maxLat; lat += 3) {
      ids.add(worldCoverTileId(lon + 1e-6, lat + 1e-6)); // nudge inside the cell, avoid edge float noise
    }
  }
  return [...ids];
}

// Approximate meters-per-degree at the equator -- good enough for picking an overview level
// (not for real geodesy elsewhere in this pipeline, which already does proper local-scale math
// via lib/projection.js's localMetersPerWorldUnit where precision actually matters).
const DEG_TO_M_APPROX = 111320;

// Picks the COARSEST available overview level whose pixel size is still <= targetMetersPerPx --
// i.e. the smallest (cheapest to bulk-download) raster that's still comfortably finer than our
// sample grid spacing. Falls back to the finest available level (0) if even the coarsest level
// in the file is finer than the target (shouldn't happen for WorldCover's real 7-level pyramid
// at any sane target, but a real dataset/file could vary). Derives each level's pixel size from
// the BASE level's real geographic width (only level 0 carries a usable affine transform --
// confirmed live: calling getBoundingBox() on a non-zero level throws "no affine transformation"
// -- so every level's pixel size is computed as baseWidthDeg / level.getWidth(), not read
// directly from that level's own metadata).
async function pickOverviewLevel(tiff, baseBboxDeg, targetMetersPerPx) {
  const n = await tiff.getImageCount();
  const baseWidthDeg = baseBboxDeg[2] - baseBboxDeg[0];
  let chosen = 0, chosenPxSizeM = Infinity;
  for (let i = 0; i < n; i++) {
    const img = await tiff.getImage(i);
    const pxSizeM = (baseWidthDeg / img.getWidth()) * DEG_TO_M_APPROX;
    if (pxSizeM <= targetMetersPerPx) { chosen = i; chosenPxSizeM = pxSizeM; }
  }
  return { level: chosen, pxSizeM: chosenPxSizeM === Infinity ? (baseWidthDeg / (await tiff.getImage(0)).getWidth()) * DEG_TO_M_APPROX : chosenPxSizeM };
}

// Cheap defense-in-depth: warns (once per unexpected value) if a decoded pixel isn't one of
// WorldCover's own documented class codes -- would indicate the class-preserving-overview
// assumption (verified live against 3 real tiles this session, see module header) broke for
// some OTHER tile this build touches. Falls through to "other" either way (never crashes the
// build over a single bad pixel), but makes a real regression visible in build logs.
const KNOWN_CLASS_CODES = new Set([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 100]);
const warnedUnknownValues = new Set();
function bucketForRawValue(v) {
  if (!KNOWN_CLASS_CODES.has(v) && !warnedUnknownValues.has(v)) {
    warnedUnknownValues.add(v);
    console.warn(`terrainClassification: unexpected WorldCover pixel value ${v} (not a documented class code) -- reading as 'other'. If this recurs widely, the overview-level class-preservation assumption may not hold for this tile; consider lowering worldCoverOverviewTargetMetersPerPx.`);
  }
  return LANDCOVER_BUCKETS[v] || "other";
}

// Opens each needed WorldCover tile's GeoTIFF handle and bulk-reads its chosen overview level's
// ENTIRE raster (no window -- a full, but small, image; see module header for why this is safe)
// once per build run. Bounded-concurrency batches avoid hammering S3 with e.g. 300 simultaneous
// connections on a world-scale scenario. A tile that fails to open/read (network hiccup, or a
// genuinely uncovered ocean-only cell) is skipped with a warning, not fatal -- sampleLandCover
// degrades to "other" for points that land in the gap.
// concurrency default raised from an earlier 8: each request is now a small bulk overview read
// (~1-2MB, not the old per-point reads), hitting S3 (tolerant of much higher parallelism) --
// 16 is still bounded (never one unbounded Promise.all over every touched cell at once).
async function openWorldCoverTiles(baseUrl, bboxLonLat, targetMetersPerPx = 300, concurrency = 16) {
  const ids = worldCoverTileIdsForBbox(bboxLonLat);
  const tiles = [];
  let totalBytes = 0;
  for (let i = 0; i < ids.length; i += concurrency) {
    const batch = ids.slice(i, i + concurrency);
    const opened = await Promise.all(batch.map(async (tileId) => {
      const url = baseUrl + `ESA_WorldCover_10m_2021_v200_${tileId}_Map.tif`;
      try {
        const tiff = await GeoTIFF.fromUrl(url);
        const base = await tiff.getImage(0);
        const baseBboxDeg = base.getBoundingBox(); // [minLon, minLat, maxLon, maxLat], WGS84
        const { level, pxSizeM } = await pickOverviewLevel(tiff, baseBboxDeg, targetMetersPerPx);
        const img = await tiff.getImage(level);
        const width = img.getWidth(), height = img.getHeight();
        const rasters = await img.readRasters(); // whole (small) overview image, one bulk read
        const raster = rasters[0];
        totalBytes += raster.byteLength;
        return {
          tileId, raster, width, height, pxSizeM,
          minLon: baseBboxDeg[0], minLat: baseBboxDeg[1], maxLon: baseBboxDeg[2], maxLat: baseBboxDeg[3],
        };
      } catch (e) {
        console.warn(`terrainClassification: WorldCover tile ${tileId} unavailable (${e.message}) -- points in it read as 'other'`);
        return null;
      }
    }));
    tiles.push(...opened.filter(Boolean));
  }
  console.log(`terrainClassification: loaded ${tiles.length}/${ids.length} WorldCover overview tiles ` +
    `(${(totalBytes / 1024 / 1024).toFixed(1)}MB decoded${tiles[0] ? `, ~${tiles[0].pxSizeM.toFixed(0)}m/px` : ""})`);
  return tiles;
}

// Synchronous nearest-neighbor lookup into an already-decoded overview raster -- no I/O, same
// shape as lib/dem.js's sampleElevation minus the bilinear blend (WorldCover is categorical;
// interpolating class IDs would be meaningless).
function sampleLandCover(worldCoverTiles, lon, lat) {
  const tile = worldCoverTiles.find(t => lon >= t.minLon && lon < t.maxLon && lat >= t.minLat && lat < t.maxLat);
  if (!tile) return "other"; // gap between loaded tiles -- degrade, don't crash the build
  const pxPerDegX = tile.width / (tile.maxLon - tile.minLon);
  const pxPerDegY = tile.height / (tile.maxLat - tile.minLat);
  let px = Math.floor((lon - tile.minLon) * pxPerDegX);
  let py = Math.floor((tile.maxLat - lat) * pxPerDegY);
  px = Math.max(0, Math.min(tile.width - 1, px));
  py = Math.max(0, Math.min(tile.height - 1, py));
  return bucketForRawValue(tile.raster[py * tile.width + px]);
}

// ---- Context loading (I/O once per build) -------------------------------

// config: the resolved config.terrainClassification block (elevationSource already resolved
// by the caller, falling back to config.demElevation.source when that block is also present).
// bboxLonLat: same shape build_geo_tiles.js already computes for demSampler
// ({minLon,maxLon,minLat,maxLat}), reused when config.demElevation is also on, computed
// independently otherwise -- the concrete mechanism proving this feature works standalone.
// majorPopulatedPlaces: already-fetched GeoNames points in WORLD-UNIT {x,z} (the same frame
// tile polygons are built in -- geonamesByCountry's existing shape), pre-filtered by the
// caller to population >= thresholds.urbanPopulationFloor. No new fetch happens in this module.
// preloadedDemWindow (optional): when the caller already fetched this exact elevationSource
// over this exact bbox for a separate purpose (e.g. config.demElevation's own demSampler),
// pass the already-loaded window here to skip a fully redundant second fetch of the same
// raster -- confirmed live 2026-08-03 this was real waste and a real contributor to a
// transient pipeline crash (two large network calls to the same host instead of one).
async function loadTerrainClassificationContext(config, bboxLonLat, majorPopulatedPlaces, preloadedDemWindow) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(config.thresholds || {}) };
  // Independent fetches (different hosts/datasets) -- run concurrently instead of sequentially,
  // so total setup time is whichever one is slower, not both added together.
  const [demWindow, worldCoverTiles] = await Promise.all([
    preloadedDemWindow ? Promise.resolve(preloadedDemWindow) : loadDemWindow(config.elevationSource, bboxLonLat),
    openWorldCoverTiles(
      config.worldCoverBaseUrl || WORLDCOVER_BASE_URL_DEFAULT,
      bboxLonLat,
      config.worldCoverOverviewTargetMetersPerPx ?? 300
    ),
  ]);
  if (config.gridSpacingUnits == null) {
    console.error("config.terrainClassification.gridSpacingUnits must be set explicitly.");
    process.exit(1);
  }
  return {
    demWindow,
    worldCoverTiles,
    majorPopulatedPlaces: majorPopulatedPlaces || [],
    thresholds,
    jungleLatDeg: config.jungleLatDeg ?? 23.5,
    gridSpacingUnits: config.gridSpacingUnits,
    epsDeg: config.epsDeg ?? 0.001,
  };
}

// ---- Sampling grid -------------------------------------------------------

// Reuses lib/mesh-densify.js's generateInteriorPoints directly (a pure point-in-polygon-
// filtered grid generator, no triangulation-specific state -- triangulateDensified, the
// mesh-triangulation half of that module, is never imported here). Falls back to the tile's
// own boundary vertices only when the interior grid comes back empty (a thin/small tile can
// legitimately produce zero interior points at typical spacing, e.g. a coastal sliver) --
// this keeps the normal-tile sample count at the calibrated ~16-point default rather than
// unconditionally inflating it with however many boundary vertices a complex Voronoi cell
// happens to have.
function generateSampleGridLonLat(outerRing, holeRings, gridSpacingUnits, fromWorldXZFn) {
  let points = generateInteriorPoints(outerRing, holeRings, gridSpacingUnits);
  if (!points.length) points = outerRing;
  return points.map(p => fromWorldXZFn(p.x, p.z));
}

// ---- Per-tile classification ---------------------------------------------

function decideTerrainType(agg, thresholds, jungleLatDeg) {
  // agg.hasMajorPopulatedPlace: true if any already-filtered GeoNames point (population >=
  // thresholds.urbanPopulationFloor) falls inside this tile's polygon. Closes the false-
  // negative gap where a real city's built footprint is small enough that the sparse sample
  // grid could miss it entirely -- WorldCover's builtUpFrac alone is a real signal but can
  // under-sample a geographically small city; this does not loosen the dominance threshold
  // that guards against a rural tile with scattered small villages reading "urban".
  if (agg.builtUpFrac >= thresholds.urbanBuiltUpFrac || agg.hasMajorPopulatedPlace) return "urban";
  if (agg.meanElevM >= thresholds.mountainElevM || agg.relief >= thresholds.mountainReliefM) return "mountain";
  if (agg.wetlandFrac >= thresholds.marshWetlandFrac) return "marsh";
  if (agg.treeCoverFrac >= thresholds.forestTreeCoverFrac)
    return Math.abs(agg.centroidLat) <= jungleLatDeg ? "jungle" : "forest";
  if (agg.bareSparseVegFrac >= thresholds.desertBareFrac) return "desert";
  if (agg.relief >= thresholds.hillsReliefM || agg.meanElevM >= thresholds.hillsElevM) return "hills";
  return "plains";
}

// Synchronous whole-tile check: does any already-population-filtered GeoNames point fall
// inside this tile's polygon? Both majorPopulatedPlaces and outerRing/holeRings are in the
// same world-unit {x,z} frame (geonamesByCountry's existing shape), so no lon/lat conversion
// is needed for this check.
function hasMajorPopulatedPlaceInTile(majorPopulatedPlaces, outerRing, holeRings) {
  for (const p of majorPopulatedPlaces) {
    if (!pointInPolygon(p.x, p.z, outerRing)) continue;
    if ((holeRings || []).some(h => pointInPolygon(p.x, p.z, h))) continue;
    return true;
  }
  return false;
}

// Synchronous -- both elevation (sampleElevation) and land cover (sampleLandCover) now sample
// already-fully-decoded in-memory data (see module header for why WorldCover moved from
// point-level async reads to bulk overview reads); all real I/O happened once, up front, in
// loadTerrainClassificationContext.
function classifyTile(ctx, outerRing, holeRings, gridSpacingUnits, fromWorldXZFn) {
  const points = generateSampleGridLonLat(outerRing, holeRings, gridSpacingUnits, fromWorldXZFn);

  let sumElev = 0, minElev = Infinity, maxElev = -Infinity, sumLat = 0;
  const counts = { treeCover: 0, cropGrassland: 0, builtUp: 0, bareSparseVeg: 0, wetland: 0, water: 0, other: 0 };
  for (const { lon, lat } of points) {
    const elevM = sampleElevation(ctx.demWindow, lon, lat);
    sumElev += elevM;
    if (elevM < minElev) minElev = elevM;
    if (elevM > maxElev) maxElev = elevM;
    sumLat += lat;

    const bucket = sampleLandCover(ctx.worldCoverTiles, lon, lat);
    counts[bucket] = (counts[bucket] || 0) + 1;
  }
  const n = points.length || 1;
  const meanElevM = sumElev / n;
  const relief = (maxElev - minElev) || 0;
  const centroidLat = sumLat / n;

  const agg = {
    meanElevM, relief, centroidLat,
    builtUpFrac: counts.builtUp / n,
    treeCoverFrac: counts.treeCover / n,
    wetlandFrac: counts.wetland / n,
    bareSparseVegFrac: counts.bareSparseVeg / n,
    cropGrasslandFrac: counts.cropGrassland / n,
    hasMajorPopulatedPlace: hasMajorPopulatedPlaceInTile(ctx.majorPopulatedPlaces, outerRing, holeRings),
  };

  return decideTerrainType(agg, ctx.thresholds, ctx.jungleLatDeg);
}

module.exports = {
  loadTerrainClassificationContext,
  classifyTile,
  // exported for tests / diagnostics, not part of the two-function contract other modules rely on
  worldCoverTileId,
  worldCoverTileIdsForBbox,
  decideTerrainType,
};
