#!/usr/bin/env node
// build_geo_tiles.js — Location-agnostic GeoJSON → tile/border mesh pipeline.
//
// Usage:  node build_geo_tiles.js <scenario-config.json>
// Example: node build_geo_tiles.js scenarios/nyc_community.json
//
// Produces per-tile glTF+bin+asset.json assets, a merged borders.gltf,
// and an auto-generated JS data file (global `var` assignments) the consuming
// application loads however it likes.
//
// This file is the CLI entry + orchestration only — config loading/validation, main()'s
// step-by-step pipeline, and config-derived constants live here; reusable geometry/projection/
// mesh-building logic lives in lib/ so it stays shareable with any companion tooling that needs
// the same projection/point-in-polygon code — see lib/ modules' own header comments.

"use strict";

const fs     = require("fs");
const path   = require("path");
const polyClip = require("polygon-clipping");

const { makeProjector, projectFeature, toWorldXZ } = require("./lib/projection");
const { polygonArea2D, pointInPolygon, ringBbox, bboxClipFeatures, centroid2D, roundPoint, simplifyRing } = require("./lib/geometry");
const { toClipRing, generateSeeds, generateAnchoredSeeds, voronoiCell, clipVoronoiToRegion, mulberry32, hashStringToSeed } = require("./lib/voronoi");
const { clipPartsToRect, deriveSeaRegionParts } = require("./lib/sea-regions");
const { computeAdjacency, buildProvinceBorderEdges, buildRegionOutlineBorderEdges, computeRegionAdjacencyWeights } = require("./lib/adjacency");
const { unionRegionParts } = require("./lib/region-union");
const { pcaClusterCountry } = require("./lib/state-clustering");
const { fetchGeonamesCountry } = require("./lib/geonames");
const { buildMergedTilesGltf, buildFlatFillGltf, buildBorderGltf, writeAsset } = require("./lib/gltf-builders");
const { applyTerrainRules } = require("./lib/terrain-rules");
const { loadTerrainClassificationContext, classifyTile } = require("./lib/terrain-classification");
const { updateAttributions } = require("./lib/attributions");
const { fetchAdmin0FillFeatures, fetchAdmin0CountriesByIso } = require("./lib/admin0-fill");
const { deriveTunables, deriveMeshClipBounds } = require("./lib/projection-profile");

// ---- Load config -------------------------------------------------------

const configPath = process.argv[2];
if (!configPath) { console.error("Usage: node build_geo_tiles.js <scenario.json>"); process.exit(1); }
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

// ---- Config validation (early — before any path resolution) ------------
// Full field-shape/unrecognized-key checklist (lib/config-validate.js) -- catches a typo'd
// field name or wrong-type value with a specific diagnostic instead of a stack trace three
// modules deep. Runs before the two hand-checked fields below (kept as-is, both duplicated by
// the checklist too, since they're the two fields every other line of this file assumes exist).
{
  const { validateConfig } = require("./lib/config-validate");
  const configErrors = validateConfig(config);
  if (configErrors.length) {
    for (const err of configErrors) console.error(err);
    process.exit(1);
  }
}
if (!config.outputDataFile) {
  console.error("Config error: 'outputDataFile' is required."); process.exit(1);
}
if (!config.outputDataVar || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(config.outputDataVar)) {
  console.error("Config error: 'outputDataVar' must be a valid JavaScript identifier (e.g. \"WG_GEO\")."); process.exit(1);
}

const SCRIPT_DIR   = __dirname;
// Every path below resolves against this script's own directory (the package root), not the
// caller's cwd, so `node build_geo_tiles.js scenarios/foo.json` behaves the same regardless of
// where it's invoked from. assetsDir/outputDataFile/attributionsFile are all consumer-supplied
// config -- a scenario embedded in a larger project sets these to point wherever that project
// wants its generated assets to land; the defaults below are generic, standalone-friendly paths
// for running this scenario on its own.
const PIPELINE_ROOT = SCRIPT_DIR;
// Derive a per-scenario slug from the config filename so each scenario writes to its own
// asset directories and never collides with other scenarios in the same output folder.
// e.g. "scenarios/nyc_community.json" → "nyc-community"
const SCENARIO_SLUG = path.basename(configPath, ".json").toLowerCase().replace(/[^a-z0-9]+/g, "-");
const ASSETS_DIR   = path.resolve(PIPELINE_ROOT, config.assetsDir   || "./output/library");
const DATA_OUT     = path.resolve(PIPELINE_ROOT, config.outputDataFile);
const ATTR_FILE    = path.resolve(PIPELINE_ROOT, config.attributionsFile || "./output/ATTRIBUTIONS.md");
// Prefix baked into MAP_META's *AssetPath fields (e.g. "library/local/" to match an asset
// pipeline that imports ASSETS_DIR's contents under that name) -- purely a string the consumer
// controls via config; this package has no opinion on asset-folder conventions.
const ASSET_PATH_PREFIX = config.assetPathPrefix ?? "";
const METERS_PER_UNIT = config.metersPerUnit || 200;
// Coastline/border polygons carry raw source-resolution vertices (Natural Earth etc.) --
// simplify away detail below this real-world tolerance before writing the output data, since
// it's imperceptible at this project's render/tile scale and bloats the generated data file
// the consumer has to parse. 0 disables simplification for scenarios needing full detail.
const SIMPLIFY_TOLERANCE_METERS = config.simplifyToleranceMeters ?? 500;
const SIMPLIFY_TOLERANCE_UNITS = SIMPLIFY_TOLERANCE_METERS / METERS_PER_UNIT;
// DEM-based tile elevation is opt-in via config.demElevation. Absent ->
// byte-identical flat-Y_FACE behavior everywhere below; demSampler itself is built once
// projFn/origin exist (Part 2, below).
const DEM_CONFIG = config.demElevation || null;
const _rawTpr = config.tilesPerRegion;
if (_rawTpr != null && _rawTpr < 1) console.warn(`tilesPerRegion ${_rawTpr} is < 1, clamping to 1`);
const TILES_PER_REGION = Math.max(1, _rawTpr || 3);
// Real HOI4-style province sizing (opt-in via provinceSizing.targetAreaKm2 -- scenarios without
// it keep the legacy flat TILES_PER_REGION-per-part land tiling below). When set, land tile
// count scales with each region's real (post-union, see lib/region-union.js) area, the same way
// sea tiling already scales by targetSeaTileArea, instead of a flat count regardless of size.
const PROVINCE_TARGET_AREA_KM2 = config.provinceSizing?.targetAreaKm2 ?? null;
const PROVINCE_TARGET_AREA_UNITS = PROVINCE_TARGET_AREA_KM2 != null
  ? (PROVINCE_TARGET_AREA_KM2 * 1e6) / (METERS_PER_UNIT * METERS_PER_UNIT)
  : null;
// Stage 0 Cause 2: opt-in target REGION/STATE size (one tier up from
// provinceSizing above) -- a country only enters the geometric-clustering pass if its own
// current median region area sits below this. First-guess value calibrated live against the
// Czech Republic's real median (14 kraje, ~5,140 km²): comfortably below Austria's real median
// (so Austria's legitimate Bundesländer stay untouched) and comfortably above the most fragmented
// countries this fix targets (Albania, Montenegro, North Macedonia, Switzerland). This remains
// an initial calibration; see Limitations.md. Omitted entirely (null) for scenarios that don't set it.
const TARGET_STATE_AREA_KM2 = config.targetStateAreaKm2 ?? null;
const TARGET_STATE_AREA_UNITS = TARGET_STATE_AREA_KM2 != null
  ? (TARGET_STATE_AREA_KM2 * 1e6) / (METERS_PER_UNIT * METERS_PER_UNIT)
  : null;
// Stage 1a: population-weighted power-diagram province seeding. Opt-in,
// gated behind PROVINCE_TARGET_AREA_UNITS being set (same "real HOI4-style" opt-in boundary as
// provinceSizing itself) -- scenarios without it (nyc_community.json, budapest.json) keep the
// exact legacy flat-seeding behavior, untouched. ANCHOR_RATIO is HOI4's own measured ~1-in-10
// VP-bearing-province ratio; LLOYD_ITERATIONS relaxes filler seeds
// toward their cell centroids to reduce jagged/elongated cells, real anchors are never relocated.
const ANCHOR_RATIO = config.provinceSizing?.anchorRatio ?? 0.1;
const LLOYD_ITERATIONS = config.provinceSizing?.lloydIterations ?? 2;
// Scales the power-diagram weight delta down from a naive 1:1 with PROVINCE_TARGET_AREA_UNITS --
// see the weightK derivation at its call site for why 1:1 measurably breaks (degenerate/vanishing
// cells for a filler seed sitting close to a heavy anchor). 0.15 is a first-guess correction,
// confirmed live against this scenario: cut degenerate clips from 95 (54 regions under their
// target tile count) down to 1 (1 region, 12/13 tiles) -- a 99% reduction, not a full elimination.
// Not yet stress-tested at other targetAreaKm2/anchorRatio combinations.
const ANCHOR_WEIGHT_SCALE = config.provinceSizing?.anchorWeightScale ?? 0.15;
const Y_FACE  = 0.02;
// EXPAND_M is declared later (after the projector + world origin exist, Part 2 below) --
// it's one of the distortion-sensitive tunables that can be auto-derived per projection
// (see lib/projection-profile.js), which needs projFn/origin to sample against.
const BORDER_Y = 0.03;
const BORDER_W = config.borderWidth || 0.15;
// Province-vs-state border styling: a second, visually lighter/thinner border-mesh pass for
// seams between two provinces (tiles) of the SAME state (region) -- previously never drawn at
// all (buildRegionOutlineBorderEdges only ever borders between DIFFERENT regionIds). Sits at its
// own Y between the tile fill (Y_FACE) and the state/country border (BORDER_Y) so it can never
// z-fight the state border even at a shared vertex (the two edge sets are disjoint by
// construction -- see buildProvinceBorderEdges's own header comment -- so this is a belt-and-
// braces margin, not a correctness requirement). Width/color are first-guess starting points,
// not committed values -- same "generate, inspect live, adjust" discipline as provinceSizing.
// Color checked 2026-07-28 in the unnamed 3D game engine used for validation: the previous
// [0.35,0.35,0.35] appeared near-white there, not medium-gray. The deployed glTF's baseColorFactor
// matched that value, so this was emissive-stacking-on-lit-shading overexposure (also noted in
// buildBorderGltf), not a stale asset. Lowered to compensate in that renderer; other renderers may
// shade it differently.
const PROVINCE_BORDER_Y = 0.027;
const PROVINCE_BORDER_W = config.provinceBorderWidth ?? (BORDER_W * 0.4);
const PROVINCE_BORDER_COLOR = config.provinceBorderColor || [0.18, 0.18, 0.18];
// Unmapped-land fill draws between tile fill and border decoration -- it must sit ABOVE whatever
// (technically-wrong-but-harmless) water tiles a named sea's derivation already silently painted
// across this footprint, since sea derivation only ever subtracts land the pipeline actually kept.
const UNMAPPED_LAND_Y = 0.025;
// Warm sandy tan -- deliberately a different hue family from this scenario's cool/muted
// flag-derived country palette (confirmed live: the previous cool gray [0.58,0.58,0.60] read as
// close enough to Austria's real color [0.423,0.445,0.546] to misread as the same country).
// checkUnmappedColorDistinctness (below) verifies this generically at build time rather than
// relying on this comment staying accurate if the palette or this color ever changes.
const UNMAPPED_LAND_COLOR = [0.72, 0.64, 0.48];
// The terrain palette documents the valid terrain types; only .water is read below, as before.
const WG_TERRAIN_COLORS = {
  plains:   [0.45, 0.55, 0.25],
  hills:    [0.55, 0.45, 0.30],
  mountain: [0.50, 0.48, 0.48],
  forest:   [0.20, 0.35, 0.18],
  jungle:   [0.14, 0.38, 0.16],
  marsh:    [0.35, 0.45, 0.32],
  desert:   [0.72, 0.60, 0.38],
  water:    [0.20, 0.35, 0.55],
  urban:    [0.45, 0.42, 0.40],
};

// Tile fill color is keyed by country (see buildMergedTilesGltf), not terrainType -- terrainType
// still flows through per-tile for the consumer's own gameplay logic (e.g. a combat terrain
// modifier), a concern unrelated to visuals. WG_COUNTRY_COLORS: iso_a2 (lowercase) -> [r,g,b]
// 0-1, generated by country_colors/build_country_colors.js (sibling of this script) from
// Millennium Dawn (primary) + real-flag dominant-color (fallback) -- see that script's own
// header comment for source attribution.
const WG_COUNTRY_COLORS = require("./country_colors.json");
const FALLBACK_COUNTRY_COLOR = [0.35, 0.35, 0.38]; // distinct from water blue / unmapped-land gray
// Resolves which GeoJSON property carries a region's country code -- reuses
// dissolveSmallRegions.countryField when configured (europe_ne_admin1.json), falls back to plain
// "iso_a2" otherwise so country-code capture also degrades gracefully for scenarios with no
// dissolveSmallRegions block (nyc_community.json, budapest.json have no such field at all -- every
// tile there ends up with countryCode:null and renders in FALLBACK_COUNTRY_COLOR, which is correct
// for those single-city dev fixtures).
const COUNTRY_CODE_FIELD = config.countryCodeField || config.dissolveSmallRegions?.countryField || "iso_a2";

// ---- Fetch GeoJSON -----------------------------------------------------

async function fetchGeoJson() {
  if (config.geoJsonUrl) {
    console.log("Fetching GeoJSON from", config.geoJsonUrl);
    const res = await fetch(config.geoJsonUrl);
    if (!res.ok) throw new Error("HTTP " + res.status + " fetching GeoJSON");
    return res.json();
  }
  if (config.geoJsonFile) {
    console.log("Loading GeoJSON from", config.geoJsonFile);
    return JSON.parse(fs.readFileSync(path.resolve(SCRIPT_DIR, config.geoJsonFile), "utf8"));
  }
  throw new Error("Config must have geoJsonUrl or geoJsonFile");
}

// ---- Unmapped-land color distinctness check (Part 0b) ------------------
// A cheap one-time build-warning: the unmapped-land fill must read as clearly "not a real
// country" at a glance. Rather than trust a hardcoded color choice to stay distinct forever
// (the previous cool gray silently drifted close to Austria's real color), compare it against
// every country color actually used by a tile this run and warn if any is suspiciously close.
function checkUnmappedColorDistinctness(unmappedColor, usedCountryColors) {
  const THRESH = 0.15; // empirically: below this the two colors are hard to tell apart at this palette's saturation
  for (const [cc, color] of Object.entries(usedCountryColors)) {
    const d = Math.hypot(unmappedColor[0]-color[0], unmappedColor[1]-color[1], unmappedColor[2]-color[2]);
    if (d < THRESH) {
      console.warn(`UNMAPPED_LAND_COLOR is close to country '${cc}'s color (distance ${d.toFixed(3)} < ${THRESH}) ` +
        `-- may be visually confused with unmapped land. Consider changing UNMAPPED_LAND_COLOR.`);
    }
  }
}

// ---- Rough per-feature area, in raw lon/lat coordinates (Part 0d — dissolve tier decision) ----
// NOT a real km² value (no latitude correction) -- only meaningful as a SAME-COUNTRY relative
// proxy (comparing groupByField groups within one country, at similar latitude, where the
// distortion factor is roughly constant and cancels out in a coverage-share ratio). Real tiling
// always uses the actual projected area later; this is only for the dissolve tier's "does real
// regional data meaningfully cover this country" check, below.
function roughLonLatFeatureArea(f) {
  const geom = f.geometry;
  if (!geom) return 0;
  const rings = geom.type === "Polygon" ? [geom.coordinates[0]]
    : geom.type === "MultiPolygon" ? geom.coordinates.map(poly => poly[0])
    : [];
  return rings.reduce((sum, ring) => sum + polygonArea2D(ring), 0);
}

// ---- Main --------------------------------------------------------------

async function main() {
  // 0. Probe assets directory is writable before doing any work
  try { fs.mkdirSync(ASSETS_DIR, { recursive: true }); } catch (e) {
    console.error(`Cannot create assets directory '${ASSETS_DIR}': ${e.message}`); process.exit(1);
  }

  // 1. Fetch GeoJSON
  const geojson = await fetchGeoJson();
  let features = geojson.features || [];
  console.log("Features loaded:", features.length);
  if (features.length === 0) {
    console.error("GeoJSON contains no features — nothing to tile."); process.exit(1);
  }

  // Real land the pipeline chooses not to tile (overseas territories, off-scenario countries,
  // and -- Part 0 -- countries Natural Earth's admin-1 dataset has no feature for at all) --
  // kept here (raw GeoJSON features, before either exclusion filter below discards them) so it
  // can still be rendered as a flat "unmapped land" fill once projFn/origin exist, instead of
  // silently falling through to the ground plane's water-blue color (geographically misleading:
  // this is real land, not water).
  const excludedLandFeatures = [];

  // Filter out explicitly excluded region IDs (e.g. overseas territories)
  const _excludeSet = new Set((config.excludeIds || []).map(String));
  if (_excludeSet.size) {
    const idF = config.regionIdField || "boro_cd";
    const before = features.length;
    excludedLandFeatures.push(...features.filter(f => _excludeSet.has(String(f.properties?.[idF] ?? ""))));
    features = features.filter(f => !_excludeSet.has(String(f.properties?.[idF] ?? "")));
    console.log(`excludeIds: removed ${before - features.length} features, ${features.length} remain`);
  }

  // Clip polygon parts to lat/lon bounding box (drops parts whose full extent lies outside).
  // Useful for removing e.g. Svalbard/Jan Mayen (high-lat parts of Norway) without excluding
  // the whole NO0 region. geoJsonUrl is a WORLDWIDE admin-1 dataset, so blindly capturing
  // everything this drops previously pulled in 6546 unmapped-land parts / 1M+ vertices
  // (effectively every country on Earth outside Europe) and broke the scene's own bounds
  // entirely -- confirmed live. Instead: only recover dropped parts belonging to a country
  // already in dissolveSmallRegions.excludeCountries AND that has at least one other admin-1
  // division surviving the clip (i.e. the country genuinely borders the mapped area, like
  // Russia or Morocco) -- this fills in the rest of that SAME country for full-shape visual
  // consistency (confirmed live: without this, the parts of Russia/Morocco south/east of the
  // bbox edge rendered as bare ground -- a hole -- instead of the gray unmapped-land fill used
  // for the rest of the same country). Countries with zero survivors (e.g. the US) stay fully
  // dropped, so this can't reproduce the original whole-world regression.
  // "-1"/"-99" are NOT real countries -- Natural Earth uses them as a generic "no sovereign ISO
  // code" bucket shared by dozens of unrelated disputed/special territories worldwide (Kosovo,
  // Somaliland, Guantanamo Bay, Christmas Island, the Spratly Islands, Coral Sea Islands,
  // Clipperton Island, ...). Confirmed live: because Kosovo (code "-1") has a real survivor in
  // the bbox, the survivor-recovery logic below was treating EVERY "-1"-coded feature on Earth as
  // "the same country, recoverable" -- pulling in Clipperton Island and the Coral Sea Islands as
  // the actual most extreme west/south outliers in the whole unmapped-land mesh. Excluding these
  // placeholder codes from recovery eligibility fixes that without touching real countries.
  const PLACEHOLDER_CC = new Set(["-1", "-99", ""]);
  const _excludeCcSet   = new Set(config.dissolveSmallRegions?.excludeCountries || []);
  const _excludeCcField = config.dissolveSmallRegions?.countryField || "iso_a2";
  const _droppedLand = [];
  features = bboxClipFeatures(features, config.bboxClip, "land", _excludeCcSet.size ? _droppedLand : undefined);
  if (_droppedLand.length) {
    const survivingCc = new Set(
      features.map(f => String(f.properties?.[_excludeCcField] || ""))
        .filter(cc => _excludeCcSet.has(cc) && !PLACEHOLDER_CC.has(cc))
    );
    const recovered = _droppedLand.filter(f => survivingCc.has(String(f.properties?.[_excludeCcField] || "")));
    if (recovered.length) {
      excludedLandFeatures.push(...recovered);
      console.log(`bbox-dropped land recovered for border-adjacent excluded countries (${[...survivingCc].sort().join(",")}): ${recovered.length} parts`);
    }
  }

  // Dissolve small regions step.
  //
  // Tier decision is DATA-DRIVEN, not purely area-based (2026-07-27 province/state redesign).
  // Every country attempts a real `byRegion` grouping first
  // (Natural Earth's own groupByField, e.g. "region" -- real cultural/statistical divisions),
  // regardless of size. A country only falls back to `singleton` (whole country = one state)
  // when that real grouping doesn't exist or barely covers the country -- NOT just because it's
  // smaller than some cutoff. This fixes cases like Slovenia (~20,273 km², forced singleton
  // under the old pure-area `countryThresholdKm2` cutoff despite having real 2-way statistical
  // regional data) while still correctly landing `keep` for large countries whose admin-1
  // divisions are already big enough to stand alone.
  //
  // "Degenerate" is judged by how much of the country's real area carries a genuine
  // groupByField value AT ALL (coverage), NOT by comparing individual groups' sizes against
  // each other -- the latter would wrongly flag countries with legitimately uneven-sized real
  // regions (e.g. France's small-but-real Île-de-France sitting next to much bigger rural
  // régions) as "degenerate". Area here (roughLonLatFeatureArea, above) is a same-country
  // relative proxy (raw lon/lat shoelace, no latitude correction) -- adequate for a
  // coverage-share threshold, not a claim of real km².
  //
  // Countries landing on `singleton` (whether via the tiny-microstate fast path, a degenerate
  // byRegion attempt, or a curated admin0Countries.overrides entry) automatically source their
  // geometry from admin-0 (whole-country outline) instead of admin-1: a singleton-tier country
  // was always going to discard its admin-1 internal division boundaries anyway (they'd just
  // get unioned away, see lib/region-union.js), so using the authoritative admin-0 outline
  // directly skips that union work entirely and avoids union-seam artifacts. `byRegion`/`keep`
  // countries are unaffected -- they need the real admin-1 internal boundaries to draw their
  // split, so they keep admin-1 sourcing exactly as before.
  //
  // countryDisplayNames (Part 2): captures countryCode -> real display name (Natural Earth's
  // "admin" property) the first time each country code is seen here -- the one piece of data
  // WG_GEO_COUNTRY_REGIONS needs that regionDefsMap doesn't already carry per-region.
  const countryDisplayNames = new Map();
  if (config.dissolveSmallRegions) {
    const dc          = config.dissolveSmallRegions;
    const countryFld  = dc.countryField  || "iso_a2";
    const groupFld    = dc.groupByField  || "region";
    const areaLookup  = dc.countryAreaKm2 || {};
    // Below this, skip the byRegion attempt entirely -- for a country this tiny, a meaningful
    // sub-division practically never exists, so the check is pure overhead.
    const microstateThr   = dc.microstateThresholdKm2 ?? 3000;
    // Fraction of a country's (rough, relative) area that must carry a real groupByField value
    // for its byRegion split to count as real rather than degenerate.
    const minGroupedShare = dc.degenerateGroupMinShareOfArea ?? 0.7;
    const excludeSet  = new Set(dc.excludeCountries || []);
    const idFld   = config.regionIdField   || "adm1_code";
    const nameFld = config.regionNameField || "name";

    // Remove completely excluded countries
    if (excludeSet.size) {
      const before = features.length;
      excludedLandFeatures.push(...features.filter(f => excludeSet.has(String(f.properties?.[countryFld] || ""))));
      features = features.filter(f => !excludeSet.has(String(f.properties?.[countryFld] || "")));
      console.log(`dissolve: excluded ${before - features.length} features from [${[...excludeSet].join(",")}]`);
    }

    // Count features per country, and index them for the byRegion-coverage check below
    const featureCountByCC = {};
    const featuresByCC = new Map();
    for (const f of features) {
      const cc = String(f.properties?.[countryFld] || "??");
      featureCountByCC[cc] = (featureCountByCC[cc] || 0) + 1;
      if (!featuresByCC.has(cc)) featuresByCC.set(cc, []);
      featuresByCC.get(cc).push(f);
    }

    // Decide dissolve tier for each country (see header comment above for the full rule)
    const dissolveMode = {}; // cc → "singleton" | "byRegion" | "keep"
    const admin0Cc = new Set(); // country codes resolved to admin-0 (whole-country) sourcing
    for (const [cc, count] of Object.entries(featureCountByCC)) {
      const totalKm2  = areaLookup[cc];
      if (totalKm2 == null) {
        dissolveMode[cc] = "keep"; // unknown country — leave as-is
        continue;
      }

      if (totalKm2 < microstateThr) {
        dissolveMode[cc] = "singleton";
        admin0Cc.add(cc);
        continue;
      }

      let groupedArea = 0, totalArea = 0;
      const groupAreas = new Map();
      for (const f of featuresByCC.get(cc) || []) {
        const area = roughLonLatFeatureArea(f);
        totalArea += area;
        const rv = f.properties?.[groupFld] ? String(f.properties[groupFld]) : null;
        if (rv) { groupAreas.set(rv, (groupAreas.get(rv) || 0) + area); groupedArea += area; }
      }
      const realGrouping = groupAreas.size >= 2 && totalArea > 0 && (groupedArea / totalArea) >= minGroupedShare;

      // No real byRegion data (or it's degenerate) -- `keep` (each admin-1 division stands alone
      // as its own region), NEVER an automatic singleton fallback here. A country like Austria
      // (9 real, legitimate Bundesländer, no higher-level groupByField data in this dataset)
      // must NOT collapse to one mega-state just because its median admin-1 size is smallish --
      // that would throw away perfectly good real sub-national data, the exact thing this
      // data-driven rule exists to avoid (confirmed live: an earlier version of this check used
      // `estimatedMedian < medianThr` to fall back to singleton here, which silently collapsed
      // Austria/Poland/Finland/Czechia/... -- all large countries with no `region`-field grouping
      // in this dataset -- into one tile-per-country each; `keep` is what this pipeline's
      // grouping-construction step already does anyway for a `byRegion`-tier feature with no
      // group value, so this is not a behavior change from before this redesign, just an
      // explicit/correct label instead of an accidental one).
      dissolveMode[cc] = realGrouping ? "byRegion" : "keep";
    }

    // fillMissingCountries (Part 0a, below) already routes these countries' whole-country
    // admin-0 shape into the flat "unmapped land" visual fill -- deliberately NOT playable
    // tiles/countries (their real area is smaller than this scenario's own border width).
    // They're also genuine microstates, so the automatic tier check above would
    // otherwise ALSO pull them into admin0Cc for real tiling here -- a double-render (a flat
    // fill AND a real tiny tile for the same country) that migrating them to real single-tile
    // countries was explicitly left out of scope for this pass to decide. Exclude them from
    // admin0Cc unconditionally so they keep flowing through their original admin-1 features
    // (which minPolygonAreaUnits already filters into nothing today, same as before this
    // redesign) -- a curated admin0Countries.overrides entry can still re-opt a specific one in
    // in a future pass, once that migration is a deliberate decision, not a side effect.
    for (const cc of config.fillMissingCountries?.isoCodes || []) admin0Cc.delete(String(cc).toUpperCase());

    // Curated per-country overrides always win, in either direction (same escape-hatch pattern
    // as excludeCountries/fillMissingCountries.isoCodes elsewhere in this pipeline).
    const admin0Cfg = config.admin0Countries || null;
    if (admin0Cfg && admin0Cfg.overrides) {
      for (const [cc, mode] of Object.entries(admin0Cfg.overrides)) {
        if (mode === "admin0") {
          admin0Cc.add(cc);
          if (dissolveMode[cc]) dissolveMode[cc] = "singleton"; // admin-0 has no internal divisions to split by
        } else if (mode === "admin1") {
          admin0Cc.delete(cc);
        }
      }
    }

    // Log decisions
    const modeGroups = { singleton: [], byRegion: [], keep: [] };
    for (const [cc, mode] of Object.entries(dissolveMode)) modeGroups[mode].push(cc);
    if (modeGroups.singleton.length) console.log(`dissolve → singleton (${modeGroups.singleton.length}): ${modeGroups.singleton.sort().join(",")}`);
    if (modeGroups.byRegion.length) console.log(`dissolve → byRegion  (${modeGroups.byRegion.length}): ${modeGroups.byRegion.sort().join(",")}`);
    if (modeGroups.keep.length)     console.log(`dissolve → keep      (${modeGroups.keep.length}): ${modeGroups.keep.sort().join(",")}`);
    if (admin0Cc.size) console.log(`dissolve → admin-0 sourced (${admin0Cc.size}): ${[...admin0Cc].sort().join(",")}`);

    // Splice in admin-0 whole-country features for every admin0Cc country, replacing their
    // admin-1 features entirely (see header comment above). Falls back to keeping the original
    // admin-1 features for any country fetchAdmin0CountriesByIso can't resolve (logged, not
    // silently dropped).
    if (admin0Cc.size && admin0Cfg && admin0Cfg.url) {
      const stateModeDefault = admin0Cfg.stateMode?.default || "subdivide";
      const stateModePerCc   = admin0Cfg.stateMode?.perCountry || {};
      let admin0Features = await fetchAdmin0CountriesByIso(admin0Cfg.url, [...admin0Cc]);
      // Natural Earth's admin-0 whole-country features can bundle a remote territory as a
      // separate MultiPolygon part of the SAME feature (e.g. Denmark's admin-0 shape carrying
      // Greenland alongside mainland Denmark, unlike admin-1 where Greenland is its own feature
      // under its own code) -- the main admin-1 fetch already gets bbox-clipped (see
      // bboxClipFeatures above), so admin-0 replacements must go through the identical clip or a
      // spliced-in country can silently blow up the whole scenario's world bounds. Confirmed
      // live: omitting this clip here inflated this scenario's projected world width from
      // ~484 to ~1225 units the first time a country with a remote-territory admin-0 shape
      // (present in the auto-tier's countries that run at the time) got spliced in unclipped.
      if (config.bboxClip) admin0Features = bboxClipFeatures(admin0Features, config.bboxClip, "admin0-splice");
      const foundCc = new Set(admin0Features.map(f => String(f.properties?.ISO_A2 || f.properties?.iso_a2 || "").toUpperCase()));
      const missingCc = [...admin0Cc].filter(cc => !foundCc.has(String(cc).toUpperCase()));
      if (missingCc.length) {
        console.warn(`admin0Countries: no admin-0 feature found for ${missingCc.join(",")} — keeping admin-1 data for these`);
      }
      const beforeAdmin0Splice = features.length;
      features = features.filter(f => {
        const cc = String(f.properties?.[countryFld] || "");
        return !(admin0Cc.has(cc) && foundCc.has(cc.toUpperCase()));
      });
      for (const f of admin0Features) {
        const cc = String(f.properties?.ISO_A2 || f.properties?.iso_a2 || "").toUpperCase();
        const p = {
          ...f.properties,
          [countryFld]: cc,
          [idFld]: cc,
          [nameFld]: f.properties?.ADMIN || f.properties?.NAME || cc,
        };
        if ((stateModePerCc[cc] || stateModeDefault) === "single") p.__forceSingleTile = true;
        features.push({ ...f, properties: p });
      }
      console.log(`admin0Countries: ${beforeAdmin0Splice} -> ${features.length} features (${foundCc.size} countr${foundCc.size === 1 ? "y" : "ies"} switched to admin-0 whole-country source)`);
    }

    // Build groups
    const groups = new Map(); // key → { cc, name, id, feats[], isOrphan }
    for (const f of features) {
      const props = f.properties || {};
      const cc    = String(props[countryFld] || "??");
      const mode  = dissolveMode[cc] || "keep";
      let key, groupName, groupId, isOrphan = false;

      if (mode === "singleton") {
        key       = "__s__" + cc;
        groupName = String(props.admin || props.name || cc);
        groupId   = cc;
      } else if (mode === "byRegion") {
        const rv = props[groupFld] ? String(props[groupFld]) : null;
        if (rv) {
          key       = cc + ":" + rv;
          groupName = rv;
          groupId   = cc + "_" + rv.replace(/\s+/g,"_").replace(/[^a-zA-Z0-9_]/g,"").toLowerCase();
        } else {
          // No parent-region value — keep this feature as its own individual region
          // (do NOT merge into a country singleton: that would combine geographically
          //  distant polygon parts and produce broken cross-map Voronoi edges).
          // Stage 0 Cause 1: this feature is a real "orphan" -- its country
          // DOES have real byRegion data (that's why mode === "byRegion" here), just not for
          // this specific feature -- so it's a genuine candidate for the longest-shared-border
          // reassignment pass below, unlike a `keep`-tier country's features (which are ALL
          // individually standalone by design, not "missing" anything to reassign to).
          const rawId = String(props[config.regionIdField || "adm1_code"] || props.adm1_code || props.name || cc);
          key       = "__k__" + rawId;
          groupName = String(props[config.regionNameField || "name"] || rawId);
          groupId   = rawId;
          isOrphan  = true;
        }
      } else {
        // keep — each feature is its own group
        const rawId = String(props[config.regionIdField || "adm1_code"] || props.adm1_code || props.name || cc);
        key       = "__k__" + rawId;
        groupName = String(props[config.regionNameField || "name"] || rawId);
        groupId   = rawId;
      }

      // Keyed lowercase to match regionDefsMap's countryCode convention (COUNTRY_CODE_FIELD is
      // lowercased there) -- cc here is the raw (often uppercase, e.g. "GB") iso_a2 value.
      const ccLower = cc.toLowerCase();
      if (!countryDisplayNames.has(ccLower)) countryDisplayNames.set(ccLower, String(props.admin || props.name || cc));
      if (!groups.has(key)) groups.set(key, { cc, groupName, groupId, feats: [], isOrphan });
      groups.get(key).feats.push(f);
    }

    // Merge each group into one synthetic feature (MultiPolygon = all parts)
    // (idFld/nameFld declared earlier in this block, reused here)
    const merged  = [];
    for (const { cc, groupName, groupId, feats, isOrphan } of groups.values()) {
      if (feats.length === 1) {
        // Solo feature — just ensure regionId/Name fields are set
        const p = { ...feats[0].properties, [idFld]: feats[0].properties[idFld] || groupId, [nameFld]: feats[0].properties[nameFld] || groupName };
        if (isOrphan) p.__wgOrphan = true; // Stage 0 Cause 1 marker -- see reassignment pass below
        merged.push({ ...feats[0], properties: p });
        continue;
      }
      const allPolygons = [];
      for (const f of feats) {
        const geom = f.geometry;
        if (!geom) continue;
        if (geom.type === "Polygon")      allPolygons.push(geom.coordinates);
        else if (geom.type === "MultiPolygon") allPolygons.push(...geom.coordinates);
      }
      const repProps = { ...feats[0].properties, [idFld]: groupId, [nameFld]: groupName };
      if (isOrphan) repProps.__wgOrphan = true; // orphans are always solo groups; guarded here too for robustness
      merged.push({
        type: "Feature",
        geometry: { type: "MultiPolygon", coordinates: allPolygons },
        properties: repProps,
      });
    }

    const before = features.length;
    features = merged;
    console.log(`dissolve: ${before} features → ${features.length} game regions`);
  }

  // 2. Build projector + compute world origin from all coordinates
  const IS_WGS84 = (config.projection || "EPSG:26918") === "WGS84";
  const projFn = makeProjector(config.projection || "EPSG:26918");
  let minE=Infinity,minN=Infinity,maxE=-Infinity,maxN=-Infinity;
  let nanCoordCount = 0, totalCoordCount = 0;
  for (const f of features) {
    const geom = f.geometry;
    if (!geom) continue;
    let ringGroups;
    if (geom.type === "Polygon") ringGroups = geom.coordinates;
    else if (geom.type === "MultiPolygon") ringGroups = geom.coordinates.flat(1);
    else continue;
    for (const ring of ringGroups) {
      for (const [lon, lat] of ring) {
        const [e, n] = projFn(lon, lat);
        if (!isFinite(e) || !isFinite(n)) { nanCoordCount++; continue; }
        totalCoordCount++;
        if (e<minE)minE=e; if (e>maxE)maxE=e; if (n<minN)minN=n; if (n>maxN)maxN=n;
      }
    }
  }
  if (nanCoordCount > 0) {
    const pct = (nanCoordCount / (nanCoordCount + totalCoordCount) * 100).toFixed(1);
    console.warn(`${nanCoordCount} coordinates projected to non-finite values (${pct}% of total) — likely wrong CRS for this dataset.`);
    if (nanCoordCount > (nanCoordCount + totalCoordCount) * 0.1) {
      console.error("More than 10% of coordinates failed projection. Check that 'projection' matches the dataset's CRS.");
      process.exit(1);
    }
  }
  if (!isFinite(minE) || !isFinite(maxE)) {
    console.error("Could not compute valid world bounds — all coordinates may have failed projection."); process.exit(1);
  }
  // maxE is stored in origin so projectFeature can flip the x-axis.
  // In WebGPU right-handed coords (Y-up), camera looking north (+Z) has screen-right = -X,
  // meaning east (high easting) renders on the LEFT. Flipping to (maxE - e) makes
  // west = high worldX = screen-left and east = low worldX = screen-right (correct map orientation).
  const origin = { e: minE, n: minN, maxE };
  const worldW = (maxE-minE)/METERS_PER_UNIT, worldH = (maxN-minN)/METERS_PER_UNIT;
  console.log(`World size: ${worldW.toFixed(1)} × ${worldH.toFixed(1)} units at ${METERS_PER_UNIT}m/unit`);

  // Auto-derive the distortion-sensitive tunables (minPolygonAreaUnits, expandM,
  // maxBorderEdgeLengthUnits, seaData.minSeaRegionAreaUnits) for whatever projection this
  // scenario names -- see lib/projection-profile.js's own header and its per-constant
  // floor/ceiling reasoning.
  // Every field below is a FALLBACK ONLY: an explicit scenario-config value always wins, so
  // europe_ne_admin1.json's already-verified EPSG:3035 tuning is byte-for-byte unaffected.
  const DERIVED_TUNABLES = deriveTunables(config, projFn, METERS_PER_UNIT, origin, worldW, worldH);
  const EXPAND_M = config.expandM ?? DERIVED_TUNABLES.expandM;
  if (config.maxBorderEdgeLengthUnits == null) config.maxBorderEdgeLengthUnits = DERIVED_TUNABLES.maxBorderEdgeLengthUnits;
  if (config.seaData && config.seaData.minSeaRegionAreaUnits == null) {
    config.seaData.minSeaRegionAreaUnits = DERIVED_TUNABLES.seaMinSeaRegionAreaUnits;
  }

  // Inverse-projects the scenario's own world-unit bounds (not config.bboxClip, since 2 of 5
  // real scenarios don't set it) to get the geographic bbox any raster-sampling feature should
  // fetch data for. Shared by demSampler's own setup below and, independently,
  // config.terrainClassification's setup -- so a scenario running only one of the two features
  // doesn't need the other's bbox precomputed for it (each opt-in feature can stand alone).
  function computeInverseProjectedBbox(invProjFn) {
    const { fromWorldXZ } = require("./lib/projection");
    const corners = [
      fromWorldXZ(0, 0, invProjFn, origin, METERS_PER_UNIT),
      fromWorldXZ(worldW, 0, invProjFn, origin, METERS_PER_UNIT),
      fromWorldXZ(0, worldH, invProjFn, origin, METERS_PER_UNIT),
      fromWorldXZ(worldW, worldH, invProjFn, origin, METERS_PER_UNIT),
    ];
    const lons = corners.map(c => c.lon), lats = corners.map(c => c.lat);
    return {
      minLon: Math.min(...lons), maxLon: Math.max(...lons),
      minLat: Math.min(...lats), maxLat: Math.max(...lats),
    };
  }

  // DEM elevation setup (opt-in, config.demElevation). demSampler is a closure over the
  // loaded DEM window + inverse projector + local-scale machinery -- null when demElevation
  // isn't configured, so every downstream call site checks demSampler truthiness rather than
  // DEM_CONFIG directly. interiorGridSpacingUnits controls buildMergedTilesGltf's densified
  // triangulation (lib/mesh-densify.js) -- spacing is based on a representative map's
  // elevation resolution (confirmed at 5632x2048px ->
  // ~7-10km/pixel, not an arbitrary size/perf compromise).
  let demSampler = null;
  let demInteriorGridSpacingUnits = null;
  let demVerticalExaggeration = null;
  let demNormalExaggeration = null;
  let demBbox = null;
  let demInvProjFn = null;
  // Hoisted so the terrain-classification block below can reuse this exact already-fetched
  // window instead of independently re-fetching the same ETOPO source a second time -- see
  // that block's own comment for why this matters (real duplicate-fetch waste, and a real
  // contributor to a live "Error fetching data." pipeline crash under repeated back-to-back
  // builds, confirmed 2026-08-03).
  let demWindow = null;
  if (DEM_CONFIG) {
    const { makeInverseProjector, fromWorldXZ, localMetersPerWorldUnit } = require("./lib/projection");
    const { loadDemWindow, sampleElevation } = require("./lib/dem");
    const invProjFn = makeInverseProjector(config.projection || "EPSG:26918");
    demInvProjFn = invProjFn;
    demBbox = computeInverseProjectedBbox(invProjFn);
    console.log("DEM bbox (inverse-projected from world bounds):", demBbox);
    demWindow = await loadDemWindow(DEM_CONFIG.source, demBbox);
    const verticalExaggeration = DEM_CONFIG.verticalExaggeration ?? 25;
    const epsDeg = DEM_CONFIG.epsDeg ?? 0.001;
    demSampler = (x, z) => {
      const { lon, lat } = fromWorldXZ(x, z, invProjFn, origin, METERS_PER_UNIT);
      const elevM = sampleElevation(demWindow, lon, lat);
      const localMPU = localMetersPerWorldUnit(lon, lat, projFn, METERS_PER_UNIT, epsDeg);
      return Y_FACE + (elevM * verticalExaggeration) / localMPU;
    };
    demVerticalExaggeration = verticalExaggeration;
    // Stage 8: confirmed live that reusing the full position-exaggeration factor for NORMAL
    // computation too (i.e. computing normals straight off the rendered, already-exaggerated
    // Y) inflates apparent SLOPE by the same 25x used to make height differences visible --
    // measured directly on the Alps test scenario: 35% of Switzerland's mesh vertices came out
    // with a normal more than 60 degrees off vertical (min slope ~89 degrees), which is not
    // real Alpine terrain at this resolution. A real ~10 degree slope (tan~0.176) becomes
    // atan(0.176*25)=77 degrees once exaggerated -- exactly the mechanism. That's what produced
    // the "white streak" artifact: near-vertical faces catching near-grazing light at ordinary
    // sun angles. verticalExaggeration is right for POSITION (a real 1500m Alpine peak-to-valley
    // difference is otherwise invisible) but wrong for the normal used
    // in lighting, which should track real-world slope. normalExaggeration is a separate,
    // smaller factor (config-overridable) used ONLY when computing lighting normals -- position
    // stays fully exaggerated for visual readability, only the normal's implied slope is milder.
    demNormalExaggeration = DEM_CONFIG.normalExaggeration ?? Math.min(4, verticalExaggeration);
    // No auto-derived fallback -- config must set this explicitly when demElevation is on
    // (see Limitations.md for known DEM geometry and scale constraints; a DEM-cell-matched
    // default would balloon to millions of vertices).
    if (DEM_CONFIG.interiorGridSpacingUnits == null) {
      console.error("config.demElevation.interiorGridSpacingUnits must be set explicitly.");
      process.exit(1);
    }
    demInteriorGridSpacingUnits = DEM_CONFIG.interiorGridSpacingUnits;
  }
  // Coastal taper distance (Stage 4b) -- default 2x the interior grid spacing, so it scales
  // sensibly if that's tuned, without needing its own separate empirical pass right now.
  const demCoastalTaperDistanceUnits = DEM_CONFIG
    ? (DEM_CONFIG.coastalTaperDistanceUnits ?? demInteriorGridSpacingUnits * 2)
    : null;

  // Dataset-driven terrain classification -- OPT-OUT (2026-08-03; was opt-in) -- runs by
  // default for any scenario that doesn't explicitly disable it, replacing config.terrainRules
  // entirely (see lib/terrain-classification.js's own header). A scenario opts back out to the
  // old hand-authored terrainRules table with
  // `"terrainClassification": false`; an explicit object (even `{}`) or omitting the field
  // entirely both mean "run with defaults." Deliberately independent of DEM_CONFIG/demSampler
  // above: a scenario classifies terrain from real data with or without the visual relief mesh
  // on. When both are configured, the already-computed inverse projector/bbox are reused (no
  // duplicate corner math); otherwise this block computes its own, which is what actually
  // proves the two features are decoupled.
  const TERRAIN_CLASS_CONFIG = config.terrainClassification === false ? null : (config.terrainClassification || {});
  let terrainClassCtx = null;
  let terrainClassFromWorldXZ = null;
  if (TERRAIN_CLASS_CONFIG) {
    const { makeInverseProjector, fromWorldXZ } = require("./lib/projection");
    const invProjFn = demInvProjFn || makeInverseProjector(config.projection || "EPSG:26918");
    const bbox = demBbox || computeInverseProjectedBbox(invProjFn);
    // Defaults for a scenario that opts out of nothing and configures nothing: the same ETOPO
    // 2022 source every demElevation example in this repo already uses, and a ~9km real-world
    // sample-grid spacing (matches this project's own demElevation.interiorGridSpacingUnits
    // defaults, e.g. 1.125 units at metersPerUnit 8000) converted to this scenario's own
    // world-unit scale -- not a fixed world-unit constant, since that would be nonsensically
    // coarse/fine for a scenario at a very different metersPerUnit.
    const DEFAULT_ETOPO_SOURCE = "https://www.ngdc.noaa.gov/mgg/global/relief/ETOPO2022/data/60s/60s_bed_elev_gtif/ETOPO_2022_v1_60s_N90W180_bed.tif";
    const DEFAULT_GRID_SPACING_KM = 9;
    if (TERRAIN_CLASS_CONFIG.gridSpacingUnits == null) {
      TERRAIN_CLASS_CONFIG.gridSpacingUnits = (DEFAULT_GRID_SPACING_KM * 1000) / METERS_PER_UNIT;
    }
    const effectiveElevationSource = TERRAIN_CLASS_CONFIG.elevationSource || (DEM_CONFIG && DEM_CONFIG.source) || DEFAULT_ETOPO_SOURCE;
    // Reuse the already-fetched DEM window from the demElevation block above when it's the same
    // source over the same bbox (the common case: neither block overrides the other's default),
    // instead of fetching the exact same ETOPO raster a second, fully redundant time. Confirmed
    // live 2026-08-03: with terrain classification now opt-out (running by default alongside
    // demElevation), the unconditional double-fetch was real waste AND a real contributor to a
    // full pipeline crash under repeated builds (two large network calls to the same host instead
    // of one, doubling the transient-failure surface -- see loadDemWindow's own lack of retry).
    const reusableDemWindow = (DEM_CONFIG && demWindow && bbox === demBbox && effectiveElevationSource === DEM_CONFIG.source)
      ? demWindow : null;
    // majorPopulatedPlaces: filters the already-fetched GeoNames data (geonamesByCountry,
    // built later in Stage 1a -- see below) down to the urban-population floor. Since that
    // fetch happens further down in main() (after region/country discovery), this filtering
    // itself is deferred to just before the per-tile loop runs -- see the reassignment right
    // before Stage 1a's tiling loop, not here. terrainClassCtx is created now (raster context
    // has no dependency on GeoNames) with an empty majorPopulatedPlaces that gets swapped in.
    terrainClassCtx = await loadTerrainClassificationContext(
      { ...TERRAIN_CLASS_CONFIG, elevationSource: effectiveElevationSource },
      bbox,
      [],
      reusableDemWindow
    );
    terrainClassFromWorldXZ = (x, z) => fromWorldXZ(x, z, invProjFn, origin, METERS_PER_UNIT);
  }

  // Optional fixed world-space clip rectangle applied to every generated mesh (land/sea tiles,
  // borders -- via the tiles they're derived from -- and the unmapped-land fill). See
  // clipPartsToRect's own header for why this exists: real excluded-country/sea data can reach
  // far outside any gameplay-relevant area for this scenario's bbox. Chosen live 2026-07-15 via
  // representative world-coordinate probes.
  // meshClipBounds: explicit value wins; otherwise directly computed from bboxClip's own
  // projected extent (not distortion-sampled -- see deriveMeshClipBounds's header) when
  // bboxClip is set, else null (unchanged behavior for scenarios using neither, e.g.
  // nyc_community.json/budapest.json).
  const MESH_CLIP = deriveMeshClipBounds(config, projFn, origin, METERS_PER_UNIT);
  if (MESH_CLIP) {
    console.log(`meshClipBounds: X ${MESH_CLIP.minX}..${MESH_CLIP.maxX}  Z ${MESH_CLIP.minZ}..${MESH_CLIP.maxZ}`);
  }

  // Part 0a: fetch whole-country admin-0 fill features (Monaco/Liechtenstein/San Marino/Vatican
  // in europe_ne_admin1.json -- countries Natural Earth's admin-1 dataset has no feature for at
  // all) and fold them into excludedLandFeatures alongside Russia/North Africa's off-map
  // portions -- same flat "real land, not a tile" treatment, not new tiled regions/countries
  // (they're smaller than this scenario's own border width and aren't meaningful as one-tile
  // regions).
  const admin0FillFeatures = await fetchAdmin0FillFeatures(config);
  if (admin0FillFeatures.length) excludedLandFeatures.push(...admin0FillFeatures);

  // Project excluded-land features (captured above, before either exclusion filter discarded
  // them) now that projFn/origin exist. These never enter regionParts/regionDefsMap -- no
  // gameplay data, no tiles, no adjacency, no click-pick -- just raw {outerRing, holeRings, bb}
  // parts for a flat visual "unmapped land" fill (buildFlatFillGltf, below) AND (bb here lets
  // deriveSeaRegionParts's own overlap pre-filter skip the ringBbox recompute) a real subtrahend
  // for sea derivation, so excluded countries' coastlines get carved same as tiled land's.
  let excludedLandParts = [];
  for (const f of excludedLandFeatures) {
    const parts = projectFeature(f, projFn, origin, METERS_PER_UNIT);
    if (parts) excludedLandParts.push(...parts.map(p => ({ ...p, bb: ringBbox(p.outerRing) })));
  }
  if (MESH_CLIP) {
    const before = excludedLandParts.length;
    excludedLandParts = clipPartsToRect(excludedLandParts, MESH_CLIP);
    console.log(`meshClipBounds: excluded-land ${before} -> ${excludedLandParts.length} parts`);
  }
  if (excludedLandParts.length) {
    console.log(`Excluded land: ${excludedLandFeatures.length} features -> ${excludedLandParts.length} polygon parts (rendered as flat unmapped-land fill)`);
  }

  // 3. Project all region polygons
  const nameField = config.regionNameField || "boro_cd";
  const idField   = config.regionIdField   || "boro_cd";
  const MULTI_STRATEGY = config.multiPolygonStrategy || "all";
  const minArea = config.minPolygonAreaUnits ?? DERIVED_TUNABLES.minPolygonAreaUnits;

  // Fix 6: validate field names against first feature before the long run
  if (features.length) {
    const sampleProps = Object.keys((features[0].properties) || {});
    if (sampleProps.length && !sampleProps.includes(idField)) {
      console.error(`regionIdField '${idField}' not found in GeoJSON properties.`);
      console.error(`Available fields: ${sampleProps.join(", ")}`);
      process.exit(1);
    }
  }

  const regionDefsMap = new Map(); // safeId → {id, name} — one entry per logical region
  let regionParts   = [];          // one entry per polygon part (may be multiple per region)
  const seenRegionIds = new Set(); // Fix 4: duplicate ID detection
  const partCountById = {};        // tracks part index per region

  for (const f of features) {
    const props = f.properties || {};

    // Fix 5: numeric-0 IDs are falsy — use != null instead of ||
    const rawId   = (props[idField]   != null) ? String(props[idField]).trim()   : "";
    const rawName = (props[nameField] != null) ? String(props[nameField]).trim() : rawId;
    if (!rawId) { console.warn("Feature missing id field, skipping"); continue; }

    // Fix 4: append suffix to disambiguate duplicate IDs
    let safeId = "region_" + rawId.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    if (seenRegionIds.has(safeId)) {
      let n = 2;
      while (seenRegionIds.has(safeId + "_" + n)) n++;
      console.warn(`Duplicate region id '${rawId}' → disambiguated as '${safeId}_${n}'`);
      safeId = safeId + "_" + n;
    }
    seenRegionIds.add(safeId);

    // Fix 1: project all polygon parts
    const parts = projectFeature(f, projFn, origin, METERS_PER_UNIT);
    if (!parts || parts.length === 0) { console.warn("Could not project feature", rawId); continue; }

    // Register logical region once. countryCode (lowercase iso_a2, or whatever field the
    // scenario configures) drives tile fill color (buildMergedTilesGltf) -- null for scenarios
    // with no such property (nyc_community.json/budapest.json), which is fine: those tiles fall
    // back to FALLBACK_COUNTRY_COLOR uniformly.
    const countryCode = String(props[COUNTRY_CODE_FIELD] || "").toLowerCase() || null;
    if (!regionDefsMap.has(safeId)) regionDefsMap.set(safeId, { id: safeId, name: rawName, countryCode });

    // For "largest" strategy, keep only the biggest polygon part
    const partsToUse = MULTI_STRATEGY === "largest"
      ? [parts.reduce((best, p) => {
          const a = polygonArea2D(p.outerRing.map(q => [q.x, q.z]));
          const ba = polygonArea2D(best.outerRing.map(q => [q.x, q.z]));
          return a > ba ? p : best;
        })]
      : parts;

    for (const part of partsToUse) {
      const { outerRing, holeRings } = part;
      // NOTE: minPolygonAreaUnits is intentionally NOT applied here anymore -- see the
      // post-union filter below (right after unionRegionParts runs). A too-small-alone source
      // part (e.g. one London borough out of the many dissolveSmallRegions concatenates into
      // "Greater London") can still be a real, meaningful piece of its region once unioned with
      // its touching neighbors; discarding it here, before it ever gets the chance to merge,
      // left a real notch/gap in the unioned shape (confirmed live: Greater London and
      // Slovenia's central region both showed visible gaps exactly where their smallest source
      // parts had been dropped at this pre-union stage). Only a near-zero degenerate guard stays
      // here, to keep obviously-broken projection artifacts out of polyClip.union.
      const area = polygonArea2D(outerRing.map(p => [p.x, p.z]));
      if (area < 1e-6) {
        console.log(`  Skipping '${rawId}' part (area=${area.toFixed(8)}, degenerate)`);
        continue;
      }
      const bb = ringBbox(outerRing);
      const partIdx = partCountById[safeId] = (partCountById[safeId] || 0);
      partCountById[safeId]++;
      regionParts.push({ id: safeId, name: rawName, countryCode, props, outerRing, holeRings, bb, partIdx });
    }
  }
  const multiPartCount = regionParts.length - regionDefsMap.size;
  console.log(`Regions projected: ${regionDefsMap.size} (${regionParts.length} polygon parts` +
    (multiPartCount > 0 ? `, ${multiPartCount} island/exclave parts` : "") + ")");

  // Stage 0, Cause 1: reassign each orphan (a byRegion-tier country's feature
  // with no real group value, marked __wgOrphan above) directly to the real same-country sibling
  // group it shares the LONGEST actual border with -- pure geometry, no threshold/gate, high
  // confidence since the country's other correctly-tagged features already prove where the real
  // boundary is. Runs BEFORE unionRegionParts (below) so a reassigned orphan's polygon part gets
  // folded into its target's union automatically, purely by now sharing that target's `id`.
  // Cross-country matches are structurally impossible: adjacency weights are computed per country.
  // An orphan that only borders OTHER orphans (no real group touches it directly) is left
  // unreassigned here -- Stage 0 Cause 2's later country-wide size-based clustering pass resolves
  // it together with everything else in that country, if the country's median warrants it.
  {
    const orphanCount = regionParts.filter(p => p.props && p.props.__wgOrphan).length;
    if (orphanCount) {
      const byCountry = new Map();
      for (const p of regionParts) {
        const cc = p.countryCode || "";
        if (!byCountry.has(cc)) byCountry.set(cc, []);
        byCountry.get(cc).push(p);
      }
      let reassignedCount = 0, unmatchedCount = 0;
      for (const parts of byCountry.values()) {
        const countryOrphans = parts.filter(p => p.props && p.props.__wgOrphan);
        if (!countryOrphans.length) continue;
        const weights = computeRegionAdjacencyWeights(parts);
        for (const orphan of countryOrphans) {
          const neighborWeights = weights.get(orphan.id);
          let bestId = null, bestName = null, bestLen = -1;
          if (neighborWeights) {
            for (const [neighborId, len] of neighborWeights) {
              const neighborPart = parts.find(p => p.id === neighborId);
              if (!neighborPart || (neighborPart.props && neighborPart.props.__wgOrphan)) continue; // only real (non-orphan) siblings count
              if (len > bestLen) { bestLen = len; bestId = neighborId; bestName = neighborPart.name; }
            }
          }
          if (bestId) {
            orphan.id = bestId;
            orphan.name = bestName;
            reassignedCount++;
          } else {
            unmatchedCount++;
          }
        }
      }
      console.log(`Stage 0 Cause 1: ${reassignedCount}/${orphanCount} orphans reassigned to a real sibling by longest shared border` +
        (unmatchedCount ? `, ${unmatchedCount} unmatched (no real same-country neighbor touches them directly -- left for Cause 2)` : ""));
    }
  }

  // Fix 11: warn about overlapping polygon bounding boxes (O(n²), capped for large datasets)
  if (regionParts.length <= 500) {
    const bboxOverlap = (a, b) =>
      a.minX < b.maxX && a.maxX > b.minX && a.minZ < b.maxZ && a.maxZ > b.minZ;
    for (let i = 0; i < regionParts.length; i++) {
      for (let j = i + 1; j < regionParts.length; j++) {
        if (regionParts[i].id === regionParts[j].id) continue; // same region, different part
        if (!bboxOverlap(regionParts[i].bb, regionParts[j].bb)) continue;
        try {
          const inter = polyClip.intersection(
            [[toClipRing(regionParts[i].outerRing)]],
            [[toClipRing(regionParts[j].outerRing)]]
          );
          if (inter && inter.length)
            console.warn(`Overlapping regions: '${regionParts[i].id}' and '${regionParts[j].id}' — tiles will share space`);
        } catch (_) {}
      }
    }
  }

  // Union each region's own (possibly concatenated-but-touching) parts into their real
  // contiguous shape before tiling -- see lib/region-union.js's header comment for full
  // rationale. This is the actual pipeline-level fix for "a dissolved/merged region's disjoint
  // geometry parts each get their own tile, invisibly": touching-but-separately-listed
  // source polygons (e.g. dissolveSmallRegions' concatenated-not-unioned admin-1 divisions, like
  // Greater London's 22 boroughs) collapse into one real contiguous shape; genuinely disjoint
  // islands/exclaves correctly remain separate real parts. Land only here -- sea gets its own
  // real-basin derivation via deriveSeaRegionParts below, untouched.
  {
    const beforeUnion = regionParts.length;
    regionParts = unionRegionParts(regionParts);
    if (regionParts.length !== beforeUnion) {
      console.log(`Region-part union: ${beforeUnion} -> ${regionParts.length} real parts (touching concatenated parts collapsed; genuine islands/exclaves stay separate)`);
    }
  }

  // minPolygonAreaUnits applies HERE, to each real (post-union) part, not before union (see the
  // note at the per-source-part push above) -- a genuinely too-small standalone result (an
  // isolated sliver/exclave with no touching same-region neighbor to merge into) is still
  // correctly dropped, but a source part that was merely small ALONE and has since become part
  // of a bigger real shape survives.
  if (minArea > 0) {
    const beforeMinArea = regionParts.length;
    regionParts = regionParts.filter(part => {
      const area = polygonArea2D(part.outerRing.map(p => [p.x, p.z]));
      if (area < minArea) {
        console.log(`  Skipping '${part.id}' part ${part.partIdx} (post-union area=${area.toFixed(4)} < minPolygonAreaUnits=${minArea})`);
        return false;
      }
      return true;
    });
    if (regionParts.length !== beforeMinArea) {
      console.log(`minPolygonAreaUnits (post-union): ${beforeMinArea} -> ${regionParts.length} parts`);
    }
  }

  // Stage 0, Cause 2: country-level median-vs-target geometric clustering.
  // A country only enters this pass if its OWN overall median region area sits below
  // targetStateAreaKm2 -- not because any single region happens to be small. A per-region trigger
  // would sweep legitimately small-but-real regions (e.g. the UK's Greater London) into
  // clustering purely for being individually small, even though the UK as a whole isn't
  // fragmented -- verified live against real country medians before committing to this design
  // Land-only, runs on real post-union/post-minArea regions (sea has no
  // countryCode and is derived separately, below).
  if (TARGET_STATE_AREA_UNITS != null) {
    const byCountryForClustering = new Map();
    for (const p of regionParts) {
      const cc = p.countryCode;
      if (!cc) continue;
      if (!byCountryForClustering.has(cc)) byCountryForClustering.set(cc, []);
      byCountryForClustering.get(cc).push(p);
    }

    let clusteredCountries = 0, clustersFormed = 0, regionsAbsorbed = 0;
    for (const [cc, parts] of byCountryForClustering) {
      // A region can still have multiple disjoint parts (genuine islands/exclaves) even after
      // unionRegionParts -- group by id first so clustering operates on whole regions, not parts.
      const byId = new Map();
      for (const p of parts) {
        if (!byId.has(p.id)) byId.set(p.id, []);
        byId.get(p.id).push(p);
      }
      const regionSummaries = [];
      for (const [id, idParts] of byId) {
        let area = 0, sx = 0, sz = 0;
        for (const p of idParts) {
          const a = polygonArea2D(p.outerRing.map(q => [q.x, q.z]));
          const c = centroid2D(p.outerRing);
          area += a; sx += c.x * a; sz += c.z * a;
        }
        if (area <= 0) continue;
        regionSummaries.push({ id, name: idParts[0].name, area, cx: sx / area, cz: sz / area, parts: idParts });
      }
      if (regionSummaries.length < 2) continue; // nothing to cluster

      const areas = regionSummaries.map(r => r.area).sort((a, b) => a - b);
      const n = areas.length;
      const medianArea = n % 2 ? areas[(n - 1) / 2] : (areas[n / 2 - 1] + areas[n / 2]) / 2;
      if (medianArea >= TARGET_STATE_AREA_UNITS) continue; // country not fragmented -- leave alone

      const clusters = pcaClusterCountry(regionSummaries, TARGET_STATE_AREA_UNITS);
      if (!clusters.some(c => c.length > 1)) continue; // clustering produced no actual merges

      clusteredCountries++;

      // Naming (GeoNames-sourced, not Natural Earth): highest-
      // population qualifying city among a cluster's constituents, else the largest-area
      // constituent's own existing name. Fetched once per clustered country, lazily -- never for
      // a country that doesn't need it.
      let geonamesPoints = [];
      try {
        geonamesPoints = await fetchGeonamesCountry(cc);
      } catch (e) {
        console.warn(`Stage 0 Cause 2: GeoNames fetch failed for '${cc}' (${e.message}) -- naming will fall back to largest-area only`);
      }

      for (const cluster of clusters) {
        clustersFormed++;
        if (cluster.length === 1) continue; // untouched -- no reassignment/renaming needed
        regionsAbsorbed += cluster.length;

        let winnerName = null, winnerPop = -1;
        for (const region of cluster) {
          let bestPop = -1;
          for (const g of geonamesPoints) {
            const { x, z } = toWorldXZ(g.lon, g.lat, projFn, origin, METERS_PER_UNIT);
            const inRegion = region.parts.some(p =>
              pointInPolygon(x, z, p.outerRing) && !(p.holeRings || []).some(h => pointInPolygon(x, z, h)));
            if (inRegion && g.population > bestPop) bestPop = g.population;
          }
          if (bestPop > winnerPop) { winnerPop = bestPop; winnerName = region.name; }
        }
        if (winnerPop < 0) {
          // No constituent matched a real city -- fall back to the largest-area constituent's
          // own existing name (known limitation, stated in plan: a genuinely famous-but-small
          // constituent can lose its name to a bigger-but-less-notable one this way).
          winnerName = cluster.slice().sort((a, b) => b.area - a.area)[0].name;
        }
        // Reuse the largest-area constituent's own (already-valid, already-unique) id as the
        // cluster's final id -- simpler and just as stable as constructing a new synthetic one,
        // and doesn't need to match winnerName (a cluster's id and its display name are already
        // independent concepts everywhere else in this pipeline).
        const winningId = cluster.slice().sort((a, b) => b.area - a.area)[0].id;
        for (const region of cluster) {
          for (const p of region.parts) { p.id = winningId; p.name = winnerName; }
        }
      }
    }

    if (clusteredCountries) {
      console.log(`Stage 0 Cause 2: ${clusteredCountries} over-fragmented countries clustered into ` +
        `${clustersFormed} states (${regionsAbsorbed} smaller regions absorbed)`);
      // Clustering only reassigned ids among previously-separate real (post-union) shapes -- a
      // second union pass actually merges each new cluster's geometry into one final polygon.
      const beforeReunion = regionParts.length;
      regionParts = unionRegionParts(regionParts);
      console.log(`Stage 0 Cause 2 re-union: ${beforeReunion} -> ${regionParts.length} real parts`);
    }
  }

  // Stage 0 Cause 1 + Cause 2 can both change a part's id/name after regionDefsMap was first
  // populated (during the projection loop, above) -- rebuild it from the FINAL regionParts so
  // it never carries a stale entry for an id/name nothing points to anymore, and so a
  // Cause-2-renamed region's def reflects its final chosen name, not its original one. Land only
  // here -- sea regions register their own regionDefsMap entries separately, below.
  {
    const finalIds = new Set(regionParts.map(p => p.id));
    for (const id of [...regionDefsMap.keys()]) {
      if (!finalIds.has(id)) regionDefsMap.delete(id);
    }
    for (const p of regionParts) {
      const existing = regionDefsMap.get(p.id);
      if (!existing || existing.name !== p.name) {
        regionDefsMap.set(p.id, { id: p.id, name: p.name, countryCode: p.countryCode });
      }
    }
  }

  // 3b. Derive sea regions (named seas, land-subtracted) and append them into the SAME
  // regionParts/regionDefsMap land already populates -- they flow through the identical
  // tiling loop below, just tagged isSea:true with an area-scaled tile count (see below).
  const totalLandArea = regionParts.reduce((sum, r) => sum + polygonArea2D(r.outerRing.map(p => [p.x, p.z])), 0);
  // Sea's own fallback default target (below) is redefined directly from the real HOI4-style
  // province target when configured, instead of being back-derived from the legacy flat
  // TILES_PER_REGION estimate -- keeps land and sea mutually consistent without a circular
  // estimate (see provinceSizing/PROVINCE_TARGET_AREA_UNITS, top of file).
  const avgLandTileArea = PROVINCE_TARGET_AREA_UNITS != null
    ? PROVINCE_TARGET_AREA_UNITS
    : totalLandArea / Math.max(1, regionParts.length * TILES_PER_REGION);

  const seaRegionParts = await deriveSeaRegionParts(regionParts, projFn, origin, config, METERS_PER_UNIT, excludedLandParts);
  for (const sp of seaRegionParts) {
    regionParts.push(sp);
    if (!regionDefsMap.has(sp.id)) regionDefsMap.set(sp.id, { id: sp.id, name: sp.name, isSea: true, countryCode: null }); // sea has no country
  }

  // Clip land+sea region parts to the same meshClipBounds rectangle (see clipPartsToRect) --
  // land is already comfortably inside so this is a no-op there (fast path), but sea parts that
  // legitimately reach far outside the gameplay-relevant area (the North Atlantic Ocean broad-
  // tile's open-water reach, the Red Sea that leaked in via the Libya/Egypt bbox widening) get
  // truncated here, before Voronoi seeding/tiling ever sees them -- tiles and (derived from tiles)
  // border edges inherit the trimmed shape automatically, no separate border-clip step needed.
  if (MESH_CLIP) {
    const before = regionParts.length;
    regionParts = clipPartsToRect(regionParts, MESH_CLIP);
    console.log(`meshClipBounds: region parts ${before} -> ${regionParts.length}`);
  }

  // Stage 1a: pre-fetch GeoNames data once per land country (Natural Earth supplies display
  // features; GeoNames supplies populated-place data), reused by every
  // region in that country below. GeoNames, not NE, because it's dramatically more complete for
  // exactly the countries NE under-covers (confirmed live in Stage 0's research). Points with
  // population 0 are dropped -- useless as either an anchor candidate or a weight input.
  const geonamesByCountry = new Map(); // countryCode -> [{x,z,name,population}, ...] sorted desc
  const countryCapitalPoint = new Map(); // countryCode -> {x, z, name}, from the PPLC-coded row
  // Also fetched when terrainClassCtx is active (config.terrainClassification), even if
  // anchor-seeding itself is off -- its urban classification's hasMajorPopulatedPlace fallback
  // (lib/terrain-classification.js) needs the same real population data, and reuses this exact
  // fetch rather than triggering a second one.
  if ((PROVINCE_TARGET_AREA_UNITS != null && ANCHOR_RATIO > 0) || terrainClassCtx) {
    const landCountries = [...new Set(regionParts.filter(p => !p.isSea && p.countryCode).map(p => p.countryCode))];
    // Bounded-concurrency batches (was a fully sequential for-of loop -- a real, pre-existing
    // bottleneck independent of terrainClassification, ~40 countries x one round-trip each for
    // a Europe-scale scenario). geonamesByCountry/countryCapitalPoint are keyed by country code,
    // so batching changes wall-clock time only, never correctness/order-dependence.
    const GEONAMES_FETCH_CONCURRENCY = 8;
    for (let i = 0; i < landCountries.length; i += GEONAMES_FETCH_CONCURRENCY) {
      const batch = landCountries.slice(i, i + GEONAMES_FETCH_CONCURRENCY);
      await Promise.all(batch.map(async (cc) => {
        try {
          const raw = await fetchGeonamesCountry(cc);
          const projected = raw
            .filter(g => g.population > 0)
            .map(g => {
              const { x, z } = toWorldXZ(g.lon, g.lat, projFn, origin, METERS_PER_UNIT);
              return { x, z, name: g.name, population: g.population };
            })
            .sort((a, b) => b.population - a.population);
          geonamesByCountry.set(cc, projected);

          // Capital resolution, independent of the population>0/anchor-budget path above -- a real
          // capital must resolve even when it never qualifies as an anchor seed for its own region
          // (e.g. Liechtenstein's Vaduz is less populous than Schaan and would never win an anchor
          // slot, so it can never surface via the top-N-by-population city-VP path either).
          const capitalRows = raw.filter(g => g.featureCode === "PPLC");
          if (capitalRows.length) {
            const best = capitalRows.reduce((a, b) => (b.population > a.population ? b : a));
            const { x, z } = toWorldXZ(best.lon, best.lat, projFn, origin, METERS_PER_UNIT);
            // population carried forward (2026-07-29) so the WG_CITY_VP pass below can score the
            // capital by its own real size instead of an arbitrary guaranteed-minimum constant.
            countryCapitalPoint.set(cc, { x, z, name: best.name, population: best.population });
          }
        } catch (e) {
          console.warn(`Stage 1a: GeoNames fetch failed for '${cc}' (${e.message}) -- its regions fall back to plain seeding`);
        }
      }));
    }
    console.log(`Stage 1a: GeoNames loaded for ${geonamesByCountry.size}/${landCountries.length} land countries, capitals resolved for ${countryCapitalPoint.size}/${landCountries.length}`);
  }
  if (terrainClassCtx) {
    const urbanPopulationFloor = terrainClassCtx.thresholds.urbanPopulationFloor;
    const majorPopulatedPlaces = [];
    for (const points of geonamesByCountry.values()) {
      for (const p of points) if (p.population >= urbanPopulationFloor) majorPopulatedPlaces.push(p);
    }
    terrainClassCtx.majorPopulatedPlaces = majorPopulatedPlaces;
    if (!geonamesByCountry.size) {
      console.warn("terrainClassification: geonamesByCountry is empty -- urban classification's hasMajorPopulatedPlace fallback will never fire (WorldCover built-up-fraction is still active)");
    }
    console.log(`terrainClassification: ${majorPopulatedPlaces.length} populated places >= ${urbanPopulationFloor} population loaded as the urban-detection fallback`);
  }

  // Collects every anchor seed that actually became a real tile, for the VP emission pass below
  // One shared GeoNames fetch and point-in-polygon pass drives both seeding and VP assignment.
  const anchorTileHits = []; // { countryCode, tileId, cityName, population }

  // Computes, for each seed in `seeds`, the clipped cell fragment(s) against `region` -- WITHOUT
  // building tile objects or committing anything. Shared by the Lloyd-relaxation loop (which needs
  // to inspect cells to recenter seeds, repeatedly, before anything is final) and the final commit
  // pass below, so both use the exact same cell-computation logic.
  function computeCellsForSeeds(seeds, region, regionBbox) {
    const seedsXY = seeds.map(s => ({ x: s.x, y: s.z, weight: s.weight || 0 }));
    return seeds.map((_, i) => {
      const seed = seedsXY[i];
      const others = seedsXY.filter((_, j) => j !== i);
      const rawCell = voronoiCell(seed, others, {
        minX: regionBbox.minX, maxX: regionBbox.maxX,
        minZ: regionBbox.minZ, maxZ: regionBbox.maxZ,
      });
      if (!rawCell || rawCell.length < 3) return [];
      const cellXZ = rawCell.map(p => ({ x: p.x, z: p.y }));
      return clipVoronoiToRegion(cellXZ, region.outerRing, region.holeRings);
    });
  }

  // 4. Generate sub-tile seeds and compute Voronoi + clip
  const allTiles = [];
  let tileSerial = 0;
  // Sea tile count is scaled per-part by its own area, instead of one flat count for every named
  // sea. A flat count either over-tiles small seas or -- for something as large as
  // "Mediterranean Sea" -- leaves a handful of enormous tiles where a single Voronoi cell spans
  // multiple disjoint water basins. That was the actual mechanism behind the residual land/water
  // overlap: clipVoronoiToRegion keeps only the single largest-area polygon out of a cell's clip
  // result, silently dropping every island hole that belonged to a smaller disjoint basin in the
  // same oversized cell. Scaling tile count with area keeps each cell small enough to stay
  // single-basin.
  //
  // Sea tiles deliberately target a LARGER average area than land provinces (HOI4-style: a naval
  // zone covers a lot more real distance than a land province does) -- default multiplier is a
  // first-guess starting point, not a committed value, same as provinceSizing.targetAreaKm2 (see
  // top of file); needs a live visual calibration pass, not assumed. Override via
  // seaData.targetTileAreaUnits for an absolute value, or seaData.tileSizeMultiplier to scale
  // relative to avgLandTileArea instead.
  const SEA_TILE_SIZE_MULTIPLIER = config.seaData?.tileSizeMultiplier ?? 4;
  const targetSeaTileArea = (config.seaData && config.seaData.targetTileAreaUnits) || (avgLandTileArea * SEA_TILE_SIZE_MULTIPLIER);

  // regionId -> summed population, accumulated across every polygon part of that logical region
  // (same accumulate-by-id pattern as tilesPerRegionId below) -- every GeoNames P-class point with
  // population>0 already in geonamesByCountry, no extra threshold.
  const regionPopulation = {};

  for (const region of regionParts) {
    // Broad-ocean parts (scalerank 0) skip Voronoi subdivision entirely and become ONE tile
    // covering the whole derived part -- no seed placement means no sliver-shaped cells are
    // possible by construction, at the cost of visual granularity nobody will notice this far
    // from real coastline. Real islands inside it stay correctly excluded via holeRings.
    if (region.isSea && region.isBroadOcean) {
      const center = centroid2D(region.outerRing);
      allTiles.push({
        id: region.id + "_p" + region.partIdx + "_t0",
        regionId: region.id,
        position: { x: center.x, z: center.z },
        terrainType: "water",
        neighbors: [],
        _polygon: region.outerRing,
        _holeRings: region.holeRings,
        isSea: true,
        countryCode: null, // sea has no country
      });
      tileSerial++;
      continue;
    }

    let tilesWanted;
    if (region.isSea) {
      const area = polygonArea2D(region.outerRing.map(p => [p.x, p.z]));
      tilesWanted = Math.max(1, Math.round(area / targetSeaTileArea));
    } else if (region.props?.__forceSingleTile) {
      // admin0Countries.stateMode "single" -- whole country stays one province regardless of area.
      tilesWanted = 1;
    } else if (PROVINCE_TARGET_AREA_UNITS != null) {
      const area = polygonArea2D(region.outerRing.map(p => [p.x, p.z]));
      tilesWanted = Math.max(1, Math.round(area / PROVINCE_TARGET_AREA_UNITS));
    } else {
      tilesWanted = TILES_PER_REGION;
    }
    // Stage 1a: land regions (not sea, not a forced single tile) get population-weighted
    // anchor+filler seeding when provinceSizing is in effect; everything else keeps the exact
    // legacy plain-seeding path untouched. Seeded RNG per region (not Math.random) makes a
    // regeneration deterministic (see lib/voronoi.js).
    const isLandTessellated = !region.isSea && !region.props?.__forceSingleTile;
    const regionRng = mulberry32(hashStringToSeed(region.id));

    // Every GeoNames point (population>0, class "P") from this region's country that actually
    // falls inside this polygon part -- computed unconditionally (not gated on isLandTessellated)
    // because population must also be captured for __forceSingleTile countries (Liechtenstein,
    // Luxembourg, Andorra, San Marino, Malta), which skip the anchor branch below entirely and go
    // through plain generateSeeds instead. Reused by both the population aggregator immediately
    // below and the anchor-seeding branch further down, instead of running the same PIP filter
    // twice.
    const regionGeonamesPoints = (!region.isSea && region.countryCode && geonamesByCountry.has(region.countryCode))
      ? geonamesByCountry.get(region.countryCode).filter(p =>
          pointInPolygon(p.x, p.z, region.outerRing) && !(region.holeRings || []).some(h => pointInPolygon(p.x, p.z, h)))
      : [];
    if (regionGeonamesPoints.length) {
      regionPopulation[region.id] = (regionPopulation[region.id] || 0) +
        regionGeonamesPoints.reduce((sum, p) => sum + p.population, 0);
    }

    let seeds;
    if (isLandTessellated && PROVINCE_TARGET_AREA_UNITS != null && ANCHOR_RATIO > 0 && region.countryCode && geonamesByCountry.has(region.countryCode)) {
      const regionAnchorCandidates = regionGeonamesPoints;
      // Weight-delta target: on the order of one province's own area, scaled by this
      // region's own anchor population distribution rather than one fixed global constant -- a
      // region anchored by modest towns and one anchored by a huge capital both get sensible,
      // locally-meaningful weight deltas this way (Voronoi bisector math is purely local to a
      // region's own seed set, so nothing requires this to be globally comparable).
      const usedCount = Math.min(regionAnchorCandidates.length, Math.max(1, Math.ceil(tilesWanted * ANCHOR_RATIO)));
      const medianAnchorPop = usedCount > 0
        ? regionAnchorCandidates.slice(0, usedCount).map(p => p.population).sort((a, b) => a - b)[Math.floor((usedCount - 1) / 2)]
        : 0;
      // Scaled well below PROVINCE_TARGET_AREA_UNITS itself (not 1:1, despite "on the order of a
      // province's own area" being the plan's starting intuition) -- power diagrams have a real,
      // measured property this pipeline hit live: a weight delta converts to an actual bisector
      // DISTANCE shift by dividing by the inter-seed distance |n|, so for an anchor and a filler
      // seed sitting close together (near the Poisson-disk minimum spacing), a 1:1-scaled weight
      // delta can shift the bisector far enough to push the filler's ENTIRE cell outside the real
      // region polygon -- confirmed live via an isolated A/B test (anchors off: 0 degenerate
      // clips; anchors on at the original 1:1 scale: 95 degenerate clips, 54 regions under their
      // target tile count). ANCHOR_WEIGHT_SCALE is a first-guess correction, not a derived exact
      // constant -- recalibrate from real output, same discipline as every other tunable here.
      const weightK = medianAnchorPop > 0
        ? (PROVINCE_TARGET_AREA_UNITS * ANCHOR_WEIGHT_SCALE) / Math.log(1 + medianAnchorPop)
        : 0;
      const weightedAnchors = regionAnchorCandidates.map(p => ({
        x: p.x, z: p.z, weight: weightK * Math.log(1 + p.population), name: p.name, popMax: p.population,
      }));
      seeds = generateAnchoredSeeds(region.outerRing, region.holeRings, region.id, tilesWanted, weightedAnchors, ANCHOR_RATIO, regionRng);
    } else {
      seeds = generateSeeds(region.outerRing, region.holeRings, region.id, tilesWanted, { rng: regionRng });
    }

    const regionBbox = {
      minX: region.bb.minX - 1, maxX: region.bb.maxX + 1,
      minZ: region.bb.minZ - 1, maxZ: region.bb.maxZ + 1,
    };

    // Lloyd relaxation (Stage 1a, land only): recenter FILLER seeds on their own cell's centroid
    // and re-tessellate, a few times, before anything is committed -- reduces jagged/elongated
    // cells. Real anchor seeds are never relocated (the entire point of an anchor is that it's a
    // real place); only non-anchor seeds move.
    if (isLandTessellated && LLOYD_ITERATIONS > 0 && seeds.length > 1) {
      for (let iter = 0; iter < LLOYD_ITERATIONS; iter++) {
        const cellsPerSeed = computeCellsForSeeds(seeds, region, regionBbox);
        seeds = seeds.map((seed, i) => {
          if (seed.isAnchor) return seed;
          const frags = cellsPerSeed[i];
          if (!frags || !frags.length) return seed; // degenerate this pass -- keep prior position
          let totalArea = 0, cx = 0, cz = 0;
          for (const f of frags) {
            const a = polygonArea2D(f.outerRing.map(p => [p.x, p.z]));
            const c = centroid2D(f.outerRing);
            totalArea += a; cx += c.x * a; cz += c.z * a;
          }
          if (totalArea <= 0) return seed;
          return { ...seed, x: cx / totalArea, z: cz / totalArea };
        });
      }
    }

    const tilesBefore = allTiles.length; // Fix 7: track per-region tile count
    const finalCellsPerSeed = computeCellsForSeeds(seeds, region, regionBbox);

    for (let i = 0; i < seeds.length; i++) {
      const clipResults = finalCellsPerSeed[i];
      if (!clipResults || !clipResults.length) {
        console.warn(`Degenerate clip for ${region.id} part ${region.partIdx} seed ${i}`);
        continue;
      }

      // classifyTile is synchronous (lib/terrain-classification.js samples already-decoded,
      // bulk-loaded overview rasters -- see its header), so this stays a plain forEach.
      clipResults.forEach((clipResult, fragIdx) => {
        if (clipResult.outerRing.length < 3) return;
        // Tile ID includes part index so multi-part regions have unique tile IDs; a fragment
        // suffix only appears when a cell actually split (fragIdx > 0), so existing single-
        // fragment tile IDs are unaffected.
        const tileId = region.id + "_p" + region.partIdx + "_t" + i + (fragIdx > 0 ? "_f" + fragIdx : "");
        // Sea regions always render/behave as water -- neither terrainRules nor the classifier
        // ever runs for them (both are land-only concepts). Land tiles: the classifier is
        // authoritative whenever config.terrainClassification is configured (real per-tile
        // sampled data replaces the coarser, admin1/country-level terrainRules table entirely
        // for that scenario -- see lib/terrain-classification.js's header for why); otherwise
        // today's exact terrainRules-driven path runs unchanged.
        const terrain = region.isSea
          ? "water"
          : terrainClassCtx
            ? classifyTile(terrainClassCtx, clipResult.outerRing, clipResult.holeRings, TERRAIN_CLASS_CONFIG.gridSpacingUnits, terrainClassFromWorldXZ)
            : applyTerrainRules(region.id, i, seeds.length, region.props, config.terrainRules, config.defaultTerrainType);
        const center  = centroid2D(clipResult.outerRing);

        allTiles.push({
          id: tileId,
          regionId: region.id,
          position: { x: center.x, z: center.z },
          terrainType: terrain,
          neighbors: [],   // filled in after adjacency step
          _polygon: clipResult.outerRing,
          _holeRings: clipResult.holeRings, // real islands/exclaves this tile's shape excludes
          isSea: !!region.isSea,
          countryCode: region.isSea ? null : region.countryCode,
        });
        tileSerial++;

        // Stage 1a VP bookkeeping: only the seed's PRIMARY fragment (fragIdx 0) counts as "the"
        // tile for an anchor city -- a seed splitting into multiple disjoint fragments is rare
        // and its first fragment is always the one containing (or nearest) the anchor itself.
        if (seeds[i].isAnchor && fragIdx === 0) {
          anchorTileHits.push({ countryCode: region.countryCode, tileId, cityName: seeds[i].name, population: seeds[i].popMax });
        }
      });
    }

    // Fix 7: per-region tile count warning/error
    const tilesProduced = allTiles.length - tilesBefore;
    if (tilesProduced === 0) {
      console.error(`  Region '${region.id}' part ${region.partIdx}: produced 0 tiles`);
    } else if (tilesProduced < tilesWanted) {
      console.warn(`  Region '${region.id}' part ${region.partIdx}: wanted ${tilesWanted} tiles, produced ${tilesProduced}`);
    }
  }

  // Remove zero-tile ghost regions: a region that appears in regionDefsMap but has no tiles
  // in allTiles would cause tilesInRegion() to return [] at runtime, crashing any code that
  // indexes into the result (e.g. wgTiles[0]).
  const tilesPerRegionId = {};
  for (const tile of allTiles) tilesPerRegionId[tile.regionId] = (tilesPerRegionId[tile.regionId] || 0) + 1;
  for (const [safeId] of regionDefsMap) {
    if (!tilesPerRegionId[safeId]) {
      console.error(`Region '${safeId}' produced 0 tiles total — removed from output to prevent zero-tile ghost.`);
      regionDefsMap.delete(safeId);
    }
  }

  if (allTiles.length === 0) {
    console.error("No tiles generated. Check minPolygonAreaUnits, regionIdField, and projection settings."); process.exit(1);
  }
  console.log("Tiles generated:", allTiles.length);

  // Every classifyTile call is done by this point (the per-region tiling loop above is the only
  // consumer) -- release terrainClassCtx's heavy in-memory data (the DEM window + every loaded
  // WorldCover overview raster) now, before the much larger mesh-building/triangulation stage
  // below allocates its own big arrays (vertex buffers, poly2tri triangulation state). Without
  // this, both peaks stack (classification data + mesh data coexisting) even though neither
  // individually is large anymore post-redesign -- letting GC reclaim this here avoids that.
  if (terrainClassCtx) {
    terrainClassCtx.demWindow = null;
    terrainClassCtx.worldCoverTiles = null;
    terrainClassCtx = null;
  }

  // Fix 9: warn if tile count is large enough to cause slow engine loads
  if (allTiles.length > 5000) {
    console.warn(`Large dataset: ${allTiles.length} tiles. wg_geo_data.js may be slow to parse at runtime. ` +
      `Consider raising minPolygonAreaUnits or lowering tilesPerRegion.`);
  }

  // 5. Compute adjacency (tile-level neighbor graph -- gameplay only, no longer border geometry)
  const { neighbors } = computeAdjacency(allTiles);
  for (const tile of allTiles) {
    tile.neighbors = Array.from(neighbors[tile.id] || []);
  }

  // Border-mesh line geometry, sourced from each region's own dissolved outline (regionParts,
  // built pre-tiling) -- see buildRegionOutlineBorderEdges's header comment. Part 0c: also feed
  // in the unmapped-land parts (excludedLandParts) under one shared pseudo-id, so a real edge
  // like Russia/Poland gets a border line on the mapped side too, not just region-vs-region
  // seams -- these polygons come from the same source dataset as the tiled countries, so the
  // shared boundary should already be vertex-exact (same guarantee real land-land borders rely
  // on already).
  const unmappedRegionParts = excludedLandParts.map(p => ({ id: "__unmapped__", outerRing: p.outerRing, holeRings: p.holeRings || [] }));
  const crossEdges = buildRegionOutlineBorderEdges(
    [...regionParts, ...unmappedRegionParts],
    config.seaData?.seamToleranceKm,
    METERS_PER_UNIT,
  );
  console.log("Cross-region edges (borders):", crossEdges.length);

  // Province-level border-mesh seams: edges shared by 2+ tiles of the SAME region -- the exact
  // complement of crossEdges above. Sourced from allTiles' own raw polygons (post-Voronoi, the
  // real final tile shapes), reusing the same exact-vertex-match edge hashing computeAdjacency
  // just used. See buildProvinceBorderEdges's header comment for why these two edge sets can
  // never overlap/double-render.
  const provinceEdges = buildProvinceBorderEdges(allTiles);
  console.log("Intra-region province edges (borders):", provinceEdges.length);

  // 5b. Sea connected components + coastal derivation. Since sea tiles were derived directly
  // from the land polygons (see deriveSeaRegionParts), their shared edges are vertex-exact, so
  // land<->sea adjacency already fell out of computeAdjacency above with no special-casing.
  // A flood-fill over just the isSea subgraph, done once here, gives every future caller an
  // O(1) "can a ship reach here by sea" check (same componentId) instead of a live BFS.
  {
    const allTilesById = {};
    for (const t of allTiles) allTilesById[t.id] = t;

    let nextSeaComponentId = 0;
    const seaComponentIdOf = {}; // tileId -> componentId, sea tiles only
    for (const t of allTiles) {
      if (!t.isSea || seaComponentIdOf[t.id] !== undefined) continue;
      const compId = nextSeaComponentId++;
      const stack = [t.id];
      seaComponentIdOf[t.id] = compId;
      while (stack.length) {
        const cur = allTilesById[stack.pop()];
        for (const nId of cur.neighbors) {
          const n = allTilesById[nId];
          if (n && n.isSea && seaComponentIdOf[nId] === undefined) {
            seaComponentIdOf[nId] = compId;
            stack.push(nId);
          }
        }
      }
    }

    for (const t of allTiles) {
      if (t.isSea) {
        t.coastal = false; // sea tiles aren't "coastal" themselves -- that's a land-tile concept
        t.seaComponentIds = [seaComponentIdOf[t.id]];
      } else {
        const ids = new Set();
        for (const nId of t.neighbors) {
          const n = allTilesById[nId];
          if (n && n.isSea) ids.add(seaComponentIdOf[nId]);
        }
        t.coastal = ids.size > 0;
        t.seaComponentIds = Array.from(ids);
      }
    }
    console.log(`Sea connected components: ${nextSeaComponentId}, coastal land tiles: ${allTiles.filter(t => t.coastal).length}`);
  }

  // 6. Generate single merged tile asset (one glTF, one primitive per terrain type)
  //
  // Render-mesh vertex simplification: buildMergedTilesGltf used to consume each tile's raw
  // _polygon/_holeRings directly -- far denser than needed (measured ~73.5 verts/tile on the
  // real europe_ne_admin1 build) since the JSON-side tileDefs mapping below already proves
  // SIMPLIFY_TOLERANCE_UNITS-level simplification is safe at this scale (it feeds
  // point-in-polygon tile selection, more shape-sensitive than a render
  // mesh). Build a RENDER-ONLY simplified copy here -- never mutate tile._polygon/_holeRings
  // themselves, since computeAdjacency/buildTileEdgeMap/buildProvinceBorderEdges already
  // consumed the originals earlier in the pipeline (crossEdges/provinceEdges are already
  // built by this point) and must stay byte-identical.
  // Coastal DEM taper (Stage 4b, added 2026-07-30): measured live against real Norwegian
  // coastal tiles that a land tile's sampled elevation can reach 1000m+ right next to a sea
  // tile forced flat at Y_FACE -- a real, dramatic cliff, not DEM noise. For each coastal
  // land tile, gather its direct sea-neighbors' (simplified, render-mesh) boundary edges so
  // gltf-builders.js can taper demSampler's output toward Y_FACE near the actual coastline,
  // rather than the whole tile edge -- distance-based (via perpendicularDistance), not
  // exact-vertex-matched, since land-land seam testing already showed exact vertex matching
  // isn't reliable even between genuinely adjacent tiles.
  const allTilesById = {};
  for (const t of allTiles) allTilesById[t.id] = t;
  function seaNeighborSegments(tile, simplifiedById) {
    if (!tile.coastal || tile.isSea) return null;
    const segments = [];
    for (const nId of tile.neighbors) {
      const n = allTilesById[nId];
      if (!n || !n.isSea) continue;
      const simplified = simplifiedById.get(nId);
      if (!simplified) continue;
      const rings = simplified._holeRings && simplified._holeRings.length
        ? [simplified._polygon, ...simplified._holeRings] : [simplified._polygon];
      for (const ring of rings) {
        for (let i = 0; i < ring.length; i++) {
          segments.push({ a: ring[i], b: ring[(i + 1) % ring.length] });
        }
      }
    }
    return segments.length ? segments : null;
  }

  let renderPointsBefore = 0, renderPointsAfter = 0;
  const simplifiedById = new Map();
  for (const t of allTiles) {
    const _polygon = simplifyRing(t._polygon, SIMPLIFY_TOLERANCE_UNITS);
    const _holeRings = (t._holeRings || []).map(r => simplifyRing(r, SIMPLIFY_TOLERANCE_UNITS));
    renderPointsBefore += t._polygon.length + (t._holeRings || []).reduce((n, r) => n + r.length, 0);
    renderPointsAfter += _polygon.length + _holeRings.reduce((n, r) => n + r.length, 0);
    simplifiedById.set(t.id, { _polygon, _holeRings });
  }
  const renderTiles = allTiles.map(t => {
    const simplified = simplifiedById.get(t.id);
    const _seaNeighborSegments = DEM_CONFIG ? seaNeighborSegments(t, simplifiedById) : null;
    return { ...t, _polygon: simplified._polygon, _holeRings: simplified._holeRings, _seaNeighborSegments };
  });
  console.log(`Render-mesh polygon simplification (${SIMPLIFY_TOLERANCE_METERS}m tolerance): ` +
    `${renderPointsBefore} -> ${renderPointsAfter} points ` +
    `(${renderPointsBefore ? (100 * renderPointsAfter / renderPointsBefore).toFixed(1) : "0"}%)`);

  console.log("Building merged tile mesh...");
  const mergedResult = buildMergedTilesGltf(renderTiles, {
    yFace: Y_FACE,
    expandM: EXPAND_M,
    waterColor: WG_TERRAIN_COLORS.water,
    countryColors: WG_COUNTRY_COLORS,
    fallbackCountryColor: FALLBACK_COUNTRY_COLOR,
    demSampler,
    interiorGridSpacingUnits: demInteriorGridSpacingUnits,
    coastalTaperDistanceUnits: demCoastalTaperDistanceUnits,
    verticalExaggeration: demVerticalExaggeration,
    normalExaggeration: demNormalExaggeration,
  });
  const tilesDirName  = config.tilesDirName  || ("wg-tiles-"   + SCENARIO_SLUG);
  const bordersDirName = config.bordersDirName || ("wg-borders-" + SCENARIO_SLUG);
  const tilesDir = path.join(ASSETS_DIR, tilesDirName);
  writeAsset(tilesDir, null, mergedResult.gltf, mergedResult.binBuf, "wg_tiles.bin");
  console.log(`Merged tile mesh written: ${allTiles.length} tiles, ${mergedResult.gltf.meshes[0].primitives.length} country/sea primitives`);

  // Part 0b: unmapped-land color distinctness check, against every country color actually used
  // by a tile this run (not the full WG_COUNTRY_COLORS table, which includes countries this
  // scenario may never render).
  {
    const usedCountryColors = {};
    for (const [, def] of regionDefsMap) {
      if (def.countryCode && WG_COUNTRY_COLORS[def.countryCode] && !usedCountryColors[def.countryCode]) {
        usedCountryColors[def.countryCode] = WG_COUNTRY_COLORS[def.countryCode];
      }
    }
    checkUnmappedColorDistinctness(UNMAPPED_LAND_COLOR, usedCountryColors);
  }

  // 7. Generate merged border mesh
  const borderResult = buildBorderGltf(crossEdges, {
    maxBorderEdgeLengthUnits: config.maxBorderEdgeLengthUnits,
    borderY: BORDER_Y,
    borderWidth: BORDER_W,
    demSampler,
    demOffset: BORDER_Y - Y_FACE,
  });
  if (borderResult) {
    const borderDir = path.join(ASSETS_DIR, bordersDirName);
    writeAsset(borderDir, null, borderResult.gltf, borderResult.binBuf, "wg_borders.bin");
    console.log("Border mesh written:", crossEdges.length, "edges,", borderResult.gltf.accessors[0].count, "vertices");
  } else {
    console.warn("No border edges generated");
  }

  // 7a2. Generate merged province-border mesh (seams between two tiles of the same region) --
  // a second, distinct asset, deliberately not merged into the state/country border mesh above so
  // a consumer can choose to load/style/toggle it separately.
  const provinceBordersDirName = config.provinceBordersDirName || ("wg-province-borders-" + SCENARIO_SLUG);
  const provinceBorderResult = buildBorderGltf(provinceEdges, {
    maxBorderEdgeLengthUnits: config.maxBorderEdgeLengthUnits,
    borderY: PROVINCE_BORDER_Y,
    borderWidth: PROVINCE_BORDER_W,
    color: PROVINCE_BORDER_COLOR,
    binName: "wg_province_borders.bin",
    demSampler,
    demOffset: PROVINCE_BORDER_Y - Y_FACE,
  });
  if (provinceBorderResult) {
    const provinceBorderDir = path.join(ASSETS_DIR, provinceBordersDirName);
    writeAsset(provinceBorderDir, null, provinceBorderResult.gltf, provinceBorderResult.binBuf, "wg_province_borders.bin");
    console.log("Province border mesh written:", provinceEdges.length, "edges,", provinceBorderResult.gltf.accessors[0].count, "vertices");
  } else {
    console.log("No province border edges generated (every region is single-tile)");
  }

  // 7b. Generate flat "unmapped land" fill for excluded/off-map countries (real land, not water --
  // see excludedLandParts above). Purely visual: no tiles, no adjacency, no click-pick data.
  const unmappedLandDirName = config.unmappedLandDirName || ("wg-unmapped-" + SCENARIO_SLUG);
  const unmappedLandResult = buildFlatFillGltf(excludedLandParts, UNMAPPED_LAND_COLOR, UNMAPPED_LAND_Y, !demSampler);
  if (unmappedLandResult) {
    const unmappedLandDir = path.join(ASSETS_DIR, unmappedLandDirName);
    writeAsset(unmappedLandDir, null, unmappedLandResult.gltf, unmappedLandResult.binBuf, "wg_unmapped.bin");
    console.log("Unmapped-land mesh written:", excludedLandParts.length, "polygon parts,", unmappedLandResult.gltf.accessors[0].count, "vertices");
  }

  // 8. Write game data file

  // Fold accumulated population into each surviving region def. Always a number (0 default) --
  // sea/no-country regions and any scenario without provinceSizing configured just read 0, never
  // undefined. This is a SUM of GeoNames settlement-point populations landing inside the region,
  // not a true census figure -- undercounts rural population with no GeoNames point, and inherits
  // any GeoNames per-point quirks (occasional metro-area figure on a single point). Good enough
  // for relative manpower weighting, not a demographic source of truth.
  for (const [id, def] of regionDefsMap) {
    def.population = regionPopulation[id] || 0;
  }
  console.log(`Population aggregation: ${Object.values(regionPopulation).filter(p => p > 0).length}/${regionDefsMap.size} regions have nonzero population`);

  const regionDefs = Array.from(regionDefsMap.values()); // one entry per logical region

  // Part 2: auto-derive WG_..._COUNTRY_REGIONS -- one entry per real countryCode found (sea/
  // null-country regions excluded), grouping regionDefs' own {id, countryCode} the same way a
  // human would hand-transcribe it from WG_..._REGION_DEFS, plus the country's real display name
  // captured during dissolve above (countryDisplayNames).
  const countryRegions = {};
  for (const r of regionDefs) {
    if (!r.countryCode) continue;
    if (!countryRegions[r.countryCode]) {
      countryRegions[r.countryCode] = { name: countryDisplayNames.get(r.countryCode) || r.countryCode, regionIds: [] };
    }
    countryRegions[r.countryCode].regionIds.push(r.id);
  }

  // holeRings: real islands/exclaves this tile's own shape excludes (e.g. Sicily, cut out of a
  // Mediterranean Sea cell). Consumers can reject a point-in-polygon match against the outer
  // `polygon` ring if the same point also
  // falls inside one of this tile's holes -- otherwise a click on an island rendered on top of a
  // sea tile would resolve to the sea tile underneath instead of the land tile.
  let simplifiedPointsBefore = 0, simplifiedPointsAfter = 0;
  const tileDefs   = allTiles.map(({ id, regionId, position, terrainType, neighbors, _polygon, _holeRings, isSea, coastal, seaComponentIds, countryCode }) => {
    const rawPolygon = _polygon || [];
    const rawHoleRings = _holeRings || [];
    simplifiedPointsBefore += rawPolygon.length + rawHoleRings.reduce((n, r) => n + r.length, 0);
    const polygon = simplifyRing(rawPolygon, SIMPLIFY_TOLERANCE_UNITS).map(roundPoint);
    const holeRings = rawHoleRings.map(r => simplifyRing(r, SIMPLIFY_TOLERANCE_UNITS).map(roundPoint));
    simplifiedPointsAfter += polygon.length + holeRings.reduce((n, r) => n + r.length, 0);
    return { id, regionId, position: roundPoint(position), terrainType, neighbors, polygon, holeRings,
       isSea: !!isSea, coastal: !!coastal, seaComponentIds: seaComponentIds || [], countryCode: countryCode || null };
  });
  console.log(`Polygon simplification (${SIMPLIFY_TOLERANCE_METERS}m tolerance): ` +
    `${simplifiedPointsBefore} -> ${simplifiedPointsAfter} points ` +
    `(${simplifiedPointsBefore ? (100 * simplifiedPointsAfter / simplifiedPointsBefore).toFixed(1) : "0"}%)`);
  const pivot = { x: worldW / 2, z: worldH / 2 };
  const suggestedRange = Math.ceil(Math.max(worldW, worldH) * 0.75);

  // Fix 8: warn when suggestedRange is sub-unit (WGS84 used with city-scale data)
  if (suggestedRange < 1) {
    console.warn(`suggestedRange=${suggestedRange.toFixed(4)} is sub-unit. In the unnamed 3D game ` +
      `engine used for validation, ranges this small fell below its camera near-clip plane and ` +
      `could make the map invisible; other engines may differ. Use a local projection (e.g. UTM) ` +
      `with appropriate metersPerUnit instead.`);
  }

  // Built once, shared by both possible output forms below -- see docs/OUTPUT.md for the full
  // field-by-field contract. Engine-agnostic by design: config.outputFormat picks which form(s)
  // actually get written -- "js" (default, a `var ..._DEFS = [...]` file for a JS-eval-capable
  // loader -- matches this package's original, only-ever-had form), "json" (a plain .json file,
  // loadable by literally anything, no JS execution required), or "both".
  const OUTPUT_FORMAT = config.outputFormat || "js";
  const mapMeta = {
    worldBounds: { minX:0, maxX:worldW, minZ:0, maxZ:worldH },
    pivotX: pivot.x,
    pivotZ: pivot.z,
    suggestedRange,
    tilesAssetPath:  ASSET_PATH_PREFIX + tilesDirName + "/wg_tiles.gltf",
    ...(borderResult ? { borderAssetPath: ASSET_PATH_PREFIX + bordersDirName + "/wg_borders.gltf" } : {}),
    ...(provinceBorderResult ? { provinceBorderAssetPath: ASSET_PATH_PREFIX + provinceBordersDirName + "/wg_province_borders.gltf" } : {}),
    ...(unmappedLandResult ? { unmappedLandAssetPath: ASSET_PATH_PREFIX + unmappedLandDirName + "/wg_unmapped.gltf" } : {}),
    // Part 3: the raw projection origin + projection string + metersPerUnit, persisted so any
    // companion script can project a bare lon/lat point into this exact same world-unit frame
    // without re-running the full land ingestion just to re-derive it (province/VP seeding
    // itself now happens directly in this same pass -- see Stage 1a's GeoNames anchor block,
    // above -- but this stays persisted for any future standalone consumer).
    originE: origin.e,
    originN: origin.n,
    originMaxE: origin.maxE,
    projection: config.projection || "EPSG:26918",
    metersPerUnit: METERS_PER_UNIT,
    // 2026-08-02: lets a consuming renderer tell whether THIS generated map's tile-fill/border/
    // unmapped-land materials are self-lit (full emissive, demSampler absent) or depend on real
    // lighting (zero emissive, demSampler present) -- see lib/gltf-builders.js's own
    // emissiveFactor comment.
    hasDemElevation: !!demSampler,
  };

  fs.mkdirSync(path.dirname(DATA_OUT), { recursive: true });

  if (OUTPUT_FORMAT === "js" || OUTPUT_FORMAT === "both") {
    const dataJS = [
      "// AUTO-GENERATED by build_geo_tiles.js — do not edit manually",
      "// Config: " + path.basename(configPath),
      "// Generated: " + new Date().toISOString(),
      "// Tiles: " + tileDefs.length + "  Regions: " + regionDefs.length,
      "",
      // Compact (no pretty-print): this file is machine-generated and only ever loaded
      // programmatically, never hand-read -- pretty-printing just bloats it for no reader.
      "var " + config.outputDataVar + "_REGION_DEFS = " + JSON.stringify(regionDefs) + ";",
      "",
      "var " + config.outputDataVar + "_TILE_DEFS = " + JSON.stringify(tileDefs) + ";",
      "",
      "var " + config.outputDataVar + "_COUNTRY_REGIONS = " + JSON.stringify(countryRegions) + ";",
      "",
      "var " + config.outputDataVar + "_MAP_META = " + JSON.stringify(mapMeta, null, 2) + ";",
    ].join("\n");
    fs.writeFileSync(DATA_OUT, dataJS);
    console.log("Output data (JS) written to:", DATA_OUT);
  }

  if (OUTPUT_FORMAT === "json" || OUTPUT_FORMAT === "both") {
    // Plain-JSON form of the same data, for any consumer that isn't a JS-eval-capable loader --
    // same field shapes as the JS-var form (see docs/OUTPUT.md), just wrapped in one object
    // instead of split across four global `var`s. Always normalized to a real .json path
    // (DATA_OUT's own .js extension swapped, or .json appended) rather than trusting
    // config.outputDataFile's extension as-is -- a scenario that sets outputFormat: "json" but
    // never updated its outputDataFile from the original "..._geo_data.js" would otherwise get
    // plain-JSON content written into a file literally named .js, which is actively misleading
    // for a consumer (and not valid JS to include/eval).
    const jsonPath = /\.json$/i.test(DATA_OUT) ? DATA_OUT
      : /\.js$/i.test(DATA_OUT) ? DATA_OUT.replace(/\.js$/i, ".json")
      : DATA_OUT + ".json";
    fs.writeFileSync(jsonPath, JSON.stringify({ regionDefs, tileDefs, countryRegions, mapMeta }, null, 2));
    console.log("Output data (JSON) written to:", jsonPath);
  }

  console.log(`  ${regionDefs.length} regions, ${tileDefs.length} tiles, range=${suggestedRange}`);

  // Stage 1a: resolve each country's capital to a real tile ONCE, shared by both the WG_CITY_VP
  // capital-guarantee below and the WG_CITY_CAPITALS output further down (previously each did this
  // exact point-in-polygon lookup independently -- now a single shared step).
  const capitalTileByCountry = new Map(); // countryCode -> { tileId, name, population }
  if (config.cityVp) {
    for (const [cc, cap] of countryCapitalPoint) {
      const tile = allTiles.find(t =>
        !t.isSea && t.countryCode === cc &&
        pointInPolygon(cap.x, cap.z, t._polygon) && !(t._holeRings || []).some(h => pointInPolygon(cap.x, cap.z, h)));
      if (!tile) {
        console.warn(`Stage 1a: capital '${cap.name}' (${cc}) did not resolve to any tile -- omitted from WG_CITY_VP/WG_CITY_CAPITALS, no fabricated fallback`);
        continue;
      }
      capitalTileByCountry.set(cc, { tileId: tile.id, name: cap.name, population: cap.population });
    }
  }

  // Stage 1a: emit WG_CITY_VP from the GeoNames data already used for province seeding.
  //
  // 2026-07-29: population-proportional, not a fixed top-N-by-rank ladder -- real HOI4 doesn't cap
  // VP cities per country either, it just marks whichever cities are big/significant enough, so a
  // bigger/more-developed country naturally ends up with more VP-bearing tiles than a small one,
  // with no artificial per-country limit. Log-scaled so a megacity doesn't dwarf its whole region
  // (values mostly land in 1-4 for this pipeline's real European population range). Capitals
  // ALWAYS get an entry even below the population floor -- real HOI4 always marks the capital as
  // a VP province regardless of country size (e.g. Liechtenstein's Vaduz), and this codebase
  // already flagged that exact gap for the old top-N path (see capitalTileByCountry's own history:
  // Vaduz is less populous than Schaan and would never win an anchor slot or a top-N city-VP slot).
  if (config.cityVp && config.cityVp.outputFile) {
    const CITY_VP_MIN_POPULATION = config.cityVp.minPopulation || 50000; // "big enough to matter"
                                                                          // floor -- tunable, first-guess.
    const CITY_VP_LOG_BASE = config.cityVp.logBase || 10; // each further 10x population above the
                                                           // floor adds ~1 more VP.
    const cityVpFromPopulation = population =>
      Math.max(1, Math.round(Math.log(population / CITY_VP_MIN_POPULATION) / Math.log(CITY_VP_LOG_BASE)) + 1);

    const hitsByCountry = new Map();
    for (const hit of anchorTileHits) {
      if (!hit.countryCode) continue;
      if (!hitsByCountry.has(hit.countryCode)) hitsByCountry.set(hit.countryCode, []);
      hitsByCountry.get(hit.countryCode).push(hit);
    }

    // Union of countries with qualifying cities AND countries whose only VP-worthy tile is their
    // capital (e.g. every regular GeoNames city there fell below the floor, or the fetch failed).
    const countryCodes = new Set([...hitsByCountry.keys(), ...capitalTileByCountry.keys()]);
    const wgCityVp = {};
    let totalVpCities = 0;
    for (const cc of countryCodes) {
      const hits = hitsByCountry.get(cc) || [];
      const qualifying = hits.filter(h => h.population >= CITY_VP_MIN_POPULATION);
      const list = qualifying.map(hit => ({ tileId: hit.tileId, cityName: hit.cityName, vpValue: cityVpFromPopulation(hit.population) }));

      const capital = capitalTileByCountry.get(cc);
      if (capital && !list.some(e => e.tileId === capital.tileId)) {
        list.push({ tileId: capital.tileId, cityName: capital.name, vpValue: cityVpFromPopulation(capital.population) });
      }

      wgCityVp[cc] = list;
      totalVpCities += list.length;
    }
    const cityVpOut = path.resolve(SCRIPT_DIR, config.cityVp.outputFile);
    const cityVpJS = [
      "// AUTO-GENERATED by build_geo_tiles.js (Stage 1a) — do not edit manually",
      "// Generated: " + new Date().toISOString(),
      "",
      "var WG_CITY_VP = " + JSON.stringify(wgCityVp) + ";",
    ].join("\n");
    fs.mkdirSync(path.dirname(cityVpOut), { recursive: true });
    fs.writeFileSync(cityVpOut, cityVpJS);
    console.log(`WG_CITY_VP written: ${Object.keys(wgCityVp).length} countries, ${totalVpCities} cities ->`, cityVpOut);
  }

  // Stage 1a: emit WG_CITY_CAPITALS -- each country's real capital resolved to a tile (shared
  // capitalTileByCountry above). It is written to a sibling output file, separate from WG_CITY_VP.
  if (config.cityVp && config.cityVp.capitalsOutputFile) {
    const wgCityCapitals = {};
    for (const [cc, cap] of capitalTileByCountry) {
      wgCityCapitals[cc] = { tileId: cap.tileId, cityName: cap.name };
    }
    const capitalsOut = path.resolve(SCRIPT_DIR, config.cityVp.capitalsOutputFile);
    const capitalsJS = [
      "// AUTO-GENERATED by build_geo_tiles.js (Stage 1a) — do not edit manually",
      "// Generated: " + new Date().toISOString(),
      "",
      "var WG_CITY_CAPITALS = " + JSON.stringify(wgCityCapitals) + ";",
    ].join("\n");
    fs.mkdirSync(path.dirname(capitalsOut), { recursive: true });
    fs.writeFileSync(capitalsOut, capitalsJS);
    console.log(`WG_CITY_CAPITALS written: ${capitalTileByCountry.size}/${countryCapitalPoint.size} countries resolved ->`, capitalsOut);
  }

  // 9. Update ATTRIBUTIONS.md (dataset credit only, not per-tile entries)
  updateAttributions(ATTR_FILE, config.dataSourceCredit, config.name);

  console.log("\nDone.");
}

main().catch(err => { console.error("Pipeline failed:", err); process.exit(1); });
