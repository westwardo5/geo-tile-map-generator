// lib/projection-profile.js — auto-derive the pipeline's distortion-sensitive world-unit
// tunables (minPolygonAreaUnits, expandM, maxBorderEdgeLengthUnits,
// seaData.minSeaRegionAreaUnits, meshClipBounds) for WHATEVER projection a scenario config
// names, instead of requiring a human to re-tune them by hand per projection. Every value here
// is a FALLBACK: an explicit value in
// scenario config always wins, so europe_ne_admin1.json's already-verified EPSG:3035 tuning
// is byte-for-byte unaffected.
//
// Deliberately does NOT touch X/Z world-position scale (metersPerUnit stays one global
// linear rescale) -- a projection's own horizontal distortion (area growth toward the poles
// for Mercator, bearing-only-exact-at-center for Lambert azimuthal equal-area, etc.) is that
// projection's defining, deliberate property. "Correcting" it would silently flatten out the
// very reason a scenario picked that projection. DEM vertical exaggeration's own local-scale
// correction (localMetersPerWorldUnit, reused below) is untouched and out of scope here.

"use strict";

const { localMetersPerWorldUnit, makeInverseProjector, fromWorldXZ, toWorldXZ } = require("./projection");

// Real-world physical meaning of every already-verified EPSG:3035 tuning value in
// europe_ne_admin1.json (metersPerUnit: 8000) -- back-derived once so the SAME real-world
// target can be re-expressed in world units for any other projection/metersPerUnit:
//   minPolygonAreaUnits 0.5        * 8000^2 m^2/unit^2 = 32,000,000 m^2  = 32 km^2
//   expandM             0.025      * 8000   m/unit     = 200 m
//   maxBorderEdgeLengthUnits 50    * 8000   m/unit     = 400,000 m       = 400 km
//   seaData.minSeaRegionAreaUnits 8 * 8000^2 m^2/unit^2 = 512,000,000 m^2 = 512 km^2
const REFERENCE_REAL_WORLD_TARGETS = {
  minPolygonAreaKm2: 32,
  expandMeters: 200,
  maxBorderEdgeLengthKm: 400,
  seaMinAreaKm2: 512,
};

// Web Mercator's own real, standard clip latitude (EPSG:3857) -- beyond this a conformal
// cylindrical projection's y approaches infinity, so real-world Mercator-family maps simply
// never render past it. Used below as the generic "this projection/bbox combination is
// going singular" explanation, alongside a raw distortion-ratio check that also catches an
// azimuthal projection's antipodal singularity (which has no equivalent named convention).
const WEB_MERCATOR_MAX_LAT = 85.0511;
// A local scale more than this many times the bbox-center value (or its reciprocal) means
// the projection is going singular somewhere inside the requested bbox, not merely "very
// distorted" -- e.g. real Mercator scale at 85 degrees is already ~11x the equator's.
const MAX_SANE_DISTORTION_RATIO = 50;

const TARGET_SAMPLE_ARC_DEG = 12; // roughly constant real-world sample spacing (degrees of arc)
const MAX_GRID_AXIS = 25; // hard cap so a whole-world bbox still samples cheaply

function normalizeLonDeg(lon) {
  while (lon > 180) lon -= 360;
  while (lon < -180) lon += 360;
  return lon;
}

// Returns the lon/lat rectangle to sample distortion over: config.bboxClip if the scenario
// sets one, otherwise inverse-projects the scenario's own already-computed world bounds
// (the same technique the DEM elevation feature already uses to recover a bbox to fetch
// raster data for -- see build_geo_tiles.js's DEM setup) so scenarios with no bboxClip
// (nyc_community.json, budapest.json) still get a real sampling region instead of nothing.
function effectiveBbox(config, projectionString, origin, metersPerUnit, worldW, worldH) {
  if (config.bboxClip) return config.bboxClip;
  const invProjFn = makeInverseProjector(projectionString);
  const corners = [
    fromWorldXZ(0, 0, invProjFn, origin, metersPerUnit),
    fromWorldXZ(worldW, 0, invProjFn, origin, metersPerUnit),
    fromWorldXZ(0, worldH, invProjFn, origin, metersPerUnit),
    fromWorldXZ(worldW, worldH, invProjFn, origin, metersPerUnit),
  ];
  const lons = corners.map(c => c.lon), lats = corners.map(c => c.lat);
  return { minLon: Math.min(...lons), maxLon: Math.max(...lons), minLat: Math.min(...lats), maxLat: Math.max(...lats) };
}

// Samples local meters-per-world-unit scale (localMetersPerWorldUnit, already built and
// proven for DEM vertical exaggeration) across a grid spanning `bbox`. Grid density scales
// with the bbox's real span (~TARGET_SAMPLE_ARC_DEG between samples) rather than a fixed
// count, so a whole-world bbox samples proportionally more than a single-city one -- the
// same "small grid, sample and check" discipline used for screen-to-world affine calibration
// (a 5x5 screen-position grid there; this is the geometric equivalent for projection distortion).
//
// Antimeridian-aware: bbox.minLon > bbox.maxLon is treated as the standard crossing-180
// convention (walk eastward through the wrap) instead of naively interpolating
// minLon..maxLon, which would silently invert or truncate the sampled range for any
// Pacific-spanning or whole-world scenario.
function sampleLocalScale(projFn, bbox, metersPerUnit) {
  const { minLon, maxLon, minLat, maxLat } = bbox;
  const crosses = minLon > maxLon;
  const lonSpan = crosses ? (360 - minLon + maxLon) : (maxLon - minLon);
  const latSpan = Math.max(1e-6, maxLat - minLat);

  const nLon = Math.min(MAX_GRID_AXIS, Math.max(3, Math.round(Math.max(lonSpan, 1e-6) / TARGET_SAMPLE_ARC_DEG) + 1));
  const nLat = Math.min(MAX_GRID_AXIS, Math.max(3, Math.round(latSpan / TARGET_SAMPLE_ARC_DEG) + 1));

  const lons = [];
  for (let i = 0; i < nLon; i++) {
    const t = nLon === 1 ? 0 : i / (nLon - 1);
    lons.push(normalizeLonDeg(minLon + lonSpan * t));
  }
  const lats = [];
  for (let j = 0; j < nLat; j++) {
    const t = nLat === 1 ? 0 : j / (nLat - 1);
    // Clamp away from the exact pole: localMetersPerWorldUnit's own finite-difference
    // probes (and many projections' forward math) are undefined or numerically unstable
    // exactly at +-90 degrees.
    lats.push(Math.max(-89.9, Math.min(89.9, minLat + latSpan * t)));
  }

  const centerLon = normalizeLonDeg(crosses ? minLon + lonSpan / 2 : (minLon + maxLon) / 2);
  const centerLat = Math.max(-89.9, Math.min(89.9, (minLat + maxLat) / 2));
  const centerScale = localMetersPerWorldUnit(centerLon, centerLat, projFn, metersPerUnit);

  const samples = [];
  for (const lat of lats) {
    for (const lon of lons) {
      const metersPerWorldUnit = localMetersPerWorldUnit(lon, lat, projFn, metersPerUnit);
      samples.push({ lon, lat, metersPerWorldUnit, ratio: metersPerWorldUnit / centerScale });
    }
  }
  return { samples, centerLon, centerLat, centerScale, gridSize: { nLon, nLat }, bbox: { minLon, maxLon, minLat, maxLat } };
}

// Real-world maps don't render a projection past its valid domain -- they crop to it by
// convention (Web Mercator's standard +-85.0511 clip exists for exactly this reason). Fails
// fast with a specific, actionable diagnostic rather than silently deriving a nonsensical
// tunable (e.g. an astronomically large minPolygonAreaUnits that discards all real
// geography) when the scenario's bbox pushes into a near-singular zone for the chosen
// projection.
function assertDomainValidity(profile) {
  for (const s of profile.samples) {
    const nonFinite = !isFinite(s.metersPerWorldUnit) || s.metersPerWorldUnit <= 0;
    const blownUp = isFinite(s.ratio) && (s.ratio > MAX_SANE_DISTORTION_RATIO || s.ratio < 1 / MAX_SANE_DISTORTION_RATIO);
    if (!nonFinite && !blownUp) continue;

    const nearPole = Math.abs(s.lat) > WEB_MERCATOR_MAX_LAT;
    const ratioText = isFinite(s.ratio) ? `${s.ratio.toFixed(1)}x` : "non-finite (undefined)";
    console.error(
      `Projection distortion check failed at lon=${s.lon.toFixed(2)}, lat=${s.lat.toFixed(2)} ` +
      `(local scale is ${ratioText} the bbox-center value).`
    );
    console.error(
      nearPole
        ? `This latitude is beyond Web Mercator's own standard +-${WEB_MERCATOR_MAX_LAT}° clip -- real ` +
          `Mercator-family maps (e.g. Web Mercator/EPSG:3857) never render past this latitude because scale ` +
          `approaches infinity there.`
        : `This point is close to a singular point of the chosen projection (e.g. an azimuthal ` +
          `projection's antipodal point).`
    );
    console.error(
      `Fix: narrow bboxClip to stay within the projection's valid domain, or choose a projection family ` +
      `suited to this extent (e.g. an equirectangular/pseudo-cylindrical projection for whole-world coverage).`
    );
    process.exit(1);
  }
}

// Derives fallback values for the four distortion-sensitive tunables. Each real-world
// target is converted to world units using whichever extreme of the sampled local-scale
// range keeps the derived value on the SAFE side for that tunable's role:
//
//   - MIN-type floors (minPolygonAreaUnits, seaData.minSeaRegionAreaUnits: "drop anything
//     smaller than this real target") use the MOST-COMPRESSED sampled point (largest
//     meters-per-world-unit) -- this gives the smallest possible world-unit threshold, so
//     it never discards real geometry bigger than the real-world target anywhere in the
//     bbox. Consistent with this pipeline's existing "never lose real land" discipline
//     (see minPolygonAreaUnits' per-part-vs-post-union behavior).
//   - expandM (a seam-closing margin, not strictly a min/max filter) also uses the
//     most-compressed point, biasing toward the SMALLER derived margin -- this project has
//     already been burned once by an oversized Voronoi margin embedding the camera inside a
//     tile polygon (a real, documented visual artifact); an insufficient margin only risks
//     a seam, a lower-severity, already-tolerated failure mode.
//   - MAX-type ceilings (maxBorderEdgeLengthUnits: "treat anything LONGER than this real
//     target as a stray cross-sea artifact") use the MOST-STRETCHED sampled point (smallest
//     meters-per-world-unit) -- this gives the LARGEST possible world-unit threshold, so a
//     legitimate real border edge shorter than the target is never wrongly flagged anywhere
//     in the bbox.
function deriveTunables(config, projFn, metersPerUnit, origin, worldW, worldH) {
  const bbox = effectiveBbox(config, config.projection || "EPSG:26918", origin, metersPerUnit, worldW, worldH);
  const profile = sampleLocalScale(projFn, bbox, metersPerUnit);
  assertDomainValidity(profile);

  const scales = profile.samples.map(s => s.metersPerWorldUnit);
  const maxLocalMPU = Math.max(...scales); // most-compressed point
  const minLocalMPU = Math.min(...scales); // most-stretched point

  const T = REFERENCE_REAL_WORLD_TARGETS;
  const derived = {
    minPolygonAreaUnits: (T.minPolygonAreaKm2 * 1e6) / (maxLocalMPU * maxLocalMPU),
    expandM: T.expandMeters / maxLocalMPU,
    maxBorderEdgeLengthUnits: (T.maxBorderEdgeLengthKm * 1000) / minLocalMPU,
    seaMinSeaRegionAreaUnits: (T.seaMinAreaKm2 * 1e6) / (maxLocalMPU * maxLocalMPU),
  };

  console.log(
    `Projection distortion profile: bbox lon ${bbox.minLon.toFixed(2)}..${bbox.maxLon.toFixed(2)}, ` +
    `lat ${bbox.minLat.toFixed(2)}..${bbox.maxLat.toFixed(2)} (${profile.gridSize.nLon}x${profile.gridSize.nLat} ` +
    `sample grid); local scale ${minLocalMPU.toFixed(1)}..${maxLocalMPU.toFixed(1)} m/world-unit ` +
    `(bbox-center: ${profile.centerScale.toFixed(1)}).`
  );
  console.log("Auto-derived distortion-sensitive tunables (used only where scenario config omits the field):");
  for (const [k, v] of Object.entries(derived)) console.log(`  ${k} = ${v.toFixed(6)}`);

  return derived;
}

// meshClipBounds is directly computable rather than distortion-sampled: it's a world-unit
// safety rectangle meant to clip out real-but-far-flung excluded-country/sea data (see its
// own comment at the build_geo_tiles.js call site), sized from the scenario's own intended
// bboxClip extent, not from distortion. Only derives when the scenario sets bboxClip (the
// only info this needs) -- a scenario with neither meshClipBounds nor bboxClip (NYC/Budapest
// today) never needed this clip and keeps its current null/no-op behavior.
function deriveMeshClipBounds(config, projFn, origin, metersPerUnit, marginMeters = 50000) {
  if (config.meshClipBounds) return config.meshClipBounds;
  if (!config.bboxClip) return null;

  const { minLon, maxLon, minLat, maxLat } = config.bboxClip;
  const corners = [
    toWorldXZ(minLon, minLat, projFn, origin, metersPerUnit),
    toWorldXZ(maxLon, minLat, projFn, origin, metersPerUnit),
    toWorldXZ(minLon, maxLat, projFn, origin, metersPerUnit),
    toWorldXZ(maxLon, maxLat, projFn, origin, metersPerUnit),
  ];
  const xs = corners.map(c => c.x), zs = corners.map(c => c.z);
  const marginUnits = marginMeters / metersPerUnit;
  return {
    minX: Math.min(...xs) - marginUnits, maxX: Math.max(...xs) + marginUnits,
    minZ: Math.min(...zs) - marginUnits, maxZ: Math.max(...zs) + marginUnits,
  };
}

module.exports = {
  REFERENCE_REAL_WORLD_TARGETS,
  WEB_MERCATOR_MAX_LAT,
  effectiveBbox,
  sampleLocalScale,
  assertDomainValidity,
  deriveTunables,
  deriveMeshClipBounds,
};
