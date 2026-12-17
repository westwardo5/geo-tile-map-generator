// lib/projection.js — coordinate projection (WGS84 lon/lat -> world-unit x/z) shared by the
// main tiling pipeline and any companion scripts that must land in the exact same coordinate
// frame.

"use strict";

const proj4 = require("proj4");
const epsg  = require("epsg");

// Normalise any CRS string to "EPSG:XXXX" format for the epsg package lookup.
function normaliseEpsg(crs) {
  if (/^EPSG:\d+$/i.test(crs)) return "EPSG:" + crs.split(":")[1];
  if (/^\d+$/.test(crs.trim())) return "EPSG:" + crs.trim();
  const urnMatch = crs.match(/EPSG::?(\d+)/i); // OGC URN: urn:ogc:def:crs:EPSG::4326
  if (urnMatch) return "EPSG:" + urnMatch[1];
  return crs; // ESRI: or unknown — pass through, tier 3 will handle it
}

// Fills in standard-default parameters (+lon_0=0 +x_0=0 +y_0=0) a raw proj4 string omits --
// a no-op for any string that already specifies its own values (only appends what's
// missing). Confirmed live: proj4 2.20.9 returns NaN for a bare "+proj=mill" (this
// the scenario's own example projection) even at
// (0,0), the exact calibration center every distortion sample is compared against -- lon_0/
// x_0/y_0 aren't implicitly defaulted to 0 for every projection family the way some (e.g.
// sinu, robin) already do internally. Explicitly appending the standard defaults fixes it
// without changing anything for a string that was already fully specified.
function completeRawProjString(raw) {
  let s = raw;
  if (!/\+lon_0=/.test(s)) s += " +lon_0=0";
  if (!/\+x_0=/.test(s))   s += " +x_0=0";
  if (!/\+y_0=/.test(s))   s += " +y_0=0";
  return s;
}

function makeProjector(targetCrs) {
  // WGS84 passthrough: lon/lat in degrees used as-is (set metersPerUnit:1 for 1°=1 world unit).
  // GeoJSON coordinates are always stored in WGS84. When a real projection is given, proj4
  // converts FROM WGS84 TO the target CRS (e.g. UTM), giving flat X/Y in meters.
  if (targetCrs === "WGS84") {
    return (lon, lat) => [lon, lat];
  }
  // Tier 1: raw proj4 string — register directly and use
  if (targetCrs.startsWith("+proj=")) {
    proj4.defs("__CUSTOM__", completeRawProjString(targetCrs));
    const converter = proj4("WGS84", "__CUSTOM__");
    return (lon, lat) => converter.forward([lon, lat]);
  }
  // Tier 2: normalise to EPSG:XXXX and look up in the bundled epsg database
  const normalised = normaliseEpsg(targetCrs);
  if (!proj4.defs(normalised)) {
    const def = epsg[normalised];
    if (def) proj4.defs(normalised, def);
  }
  if (proj4.defs(normalised)) {
    const converter = proj4("WGS84", normalised);
    return (lon, lat) => converter.forward([lon, lat]);
  }
  // Tier 3: not found anywhere
  console.error(`Unknown projection '${targetCrs}'. Supported formats:`);
  console.error(`  EPSG code:    "EPSG:32634"  or bare number "32634"`);
  console.error(`  OGC URN:      "urn:ogc:def:crs:EPSG::32634"`);
  console.error(`  Raw proj4:    "+proj=utm +zone=34 +datum=WGS84 +units=m +no_defs"`);
  console.error(`  Passthrough:  "WGS84"  (uses lon/lat degrees as world units)`);
  process.exit(1);
}

// Inverse of makeProjector: given the same targetCrs string, returns (e, n) -> [lon, lat].
// makeProjector only exposes converter.forward (it was never meant to project backward), so
// DEM elevation sampling (which must recover a mesh vertex's real-world lon/lat to sample a
// raster) needs this sibling rather than reusing makeProjector's closure.
function makeInverseProjector(targetCrs) {
  if (targetCrs === "WGS84") {
    return (x, y) => [x, y];
  }
  if (targetCrs.startsWith("+proj=")) {
    proj4.defs("__CUSTOM_INV__", completeRawProjString(targetCrs));
    const converter = proj4("WGS84", "__CUSTOM_INV__");
    return (e, n) => converter.inverse([e, n]);
  }
  const normalised = normaliseEpsg(targetCrs);
  if (!proj4.defs(normalised)) {
    const def = epsg[normalised];
    if (def) proj4.defs(normalised, def);
  }
  if (proj4.defs(normalised)) {
    const converter = proj4("WGS84", normalised);
    return (e, n) => converter.inverse([e, n]);
  }
  console.error(`Unknown projection '${targetCrs}' (inverse). Supported formats:`);
  console.error(`  EPSG code:    "EPSG:32634"  or bare number "32634"`);
  console.error(`  OGC URN:      "urn:ogc:def:crs:EPSG::32634"`);
  console.error(`  Raw proj4:    "+proj=utm +zone=34 +datum=WGS84 +units=m +no_defs"`);
  console.error(`  Passthrough:  "WGS84"  (uses lon/lat degrees as world units)`);
  process.exit(1);
}

// Inverse of toWorldXZ: recovers a mesh vertex's real-world (lon, lat) from its world-unit
// (x, z), given the same invProjFn/origin/metersPerUnit the forward projection used. Exactly
// undoes toWorldXZ's easting-flip (x = (origin.maxE - e) / metersPerUnit) and z math
// (z = (n - origin.n) / metersPerUnit) before calling the inverse projector.
function fromWorldXZ(x, z, invProjFn, origin, metersPerUnit) {
  const e = origin.maxE - x * metersPerUnit;
  const n = z * metersPerUnit + origin.n;
  const [lon, lat] = invProjFn(e, n);
  return { lon, lat };
}

// Local meters-per-world-unit scale at (lon, lat), computed by finite-differencing the
// FORWARD projector itself rather than trusting the single persisted metersPerUnit constant.
// metersPerUnit is only exactly right at whichever point a scenario's projection was
// calibrated against -- projections with latitude-dependent scale distortion (Mercator's
// scale factor diverges toward the poles; Miller and Gall-Peters vary by latitude too) make a
// single global constant progressively wrong far from that point. This generalizes uniformly
// to any proj4 string makeProjector can build, including the WGS84-passthrough edge case
// (metersPerUnit:1 there means "1 degree", not 1 meter) -- verified algebraically: with
// projFn = identity and metersPerUnit = 1, the degrees-per-unit overload cancels out and this
// still returns the correct real local meters-per-degree, no special-casing required.
function localMetersPerWorldUnit(lon, lat, projFn, metersPerUnit, epsDeg = 1e-3) {
  const DEG2RAD = Math.PI / 180, R = 6371000; // mean Earth radius; ellipsoid error <0.3%, fine
                                               // for a vertical-exaggeration scale factor
  const cosLat = Math.max(Math.cos(lat * DEG2RAD), 1e-6); // clamp near the poles to avoid Inf/NaN
  const [e0, n0] = projFn(lon, lat);
  const [e1, n1] = projFn(lon + epsDeg, lat); // east probe
  const [e2, n2] = projFn(lon, lat + epsDeg); // north probe
  const realEastM  = epsDeg * DEG2RAD * R * cosLat;
  const realNorthM = epsDeg * DEG2RAD * R;
  const scaleE = Math.hypot(e1 - e0, n1 - n0) / metersPerUnit / Math.max(realEastM, 1e-6);
  const scaleN = Math.hypot(e2 - e0, n2 - n0) / metersPerUnit / realNorthM;
  const scale = Math.sqrt(scaleE * scaleN); // isotropic proxy (geometric mean) -- good enough
                                             // for a scalar vertical exaggeration, not claiming
                                             // true per-direction anisotropic accuracy
  return 1 / scale; // meters per world-unit, LOCAL to (lon, lat)
}

// ---- Antimeridian normalization ----------------------------------------

// Adjust consecutive longitudes so no gap exceeds 180°, making antimeridian-
// crossing rings continuous (e.g. Russia: 20°…200° instead of 20°…−170°).
// Only meaningful for WGS84 passthrough; harmless on projected coords.
function normalizeRingLongitudes(coords) {
  if (!coords.length) return coords;
  const out = [[...coords[0]]];
  for (let i = 1; i < coords.length; i++) {
    let lon = coords[i][0];
    const prev = out[i - 1][0];
    while (lon - prev >  180) lon -= 360;
    while (lon - prev < -180) lon += 360;
    out.push([lon, coords[i][1]]);
  }
  return out;
}

// Projects a single [lon, lat] pair into world-unit x/z, given a projector function, the
// world origin ({e, n, maxE} computed from the full ingested coordinate set), and
// metersPerUnit. Kept standalone (not just a closure inside projectFeature) so any caller --
// including build_geo_tiles.js's own Stage 1a GeoNames anchor resolution -- can project a bare
// point into the exact same frame the tile polygons were built in, without re-deriving the
// origin itself (see WG_..._MAP_META's persisted originE/originN/originMaxE).
function toWorldXZ(lon, lat, projFn, origin, metersPerUnit) {
  const [e, n] = projFn(lon, lat);
  // Flip easting: west gets high worldX (screen-left), east gets low worldX (screen-right),
  // correcting for WebGPU right-handed Y-up where screen-right = -X when looking north.
  return { x: (origin.maxE - e) / metersPerUnit, z: (n - origin.n) / metersPerUnit };
}

// ---- GeoJSON helpers ---------------------------------------------------

// Returns all polygon parts for a GeoJSON Feature as [{outerRing, holeRings}, ...].
// Each ring is [{x,z}, ...] in world units; closing duplicate vertex is dropped.
// NOTE: antimeridian-crossing polygons (e.g. Russia at 1:110m) will have a discontinuous
// ring in the output. This causes the seed bbox to span the full world for those parts,
// but pointInPolygon filtering still produces valid tile positions in most cases.
// A proper fix requires global-reference longitude normalization (normalizeRingLongitudes
// is available as a utility but not applied here — see Fix 3 in the plan).
function projectFeature(feature, projFn, origin, metersPerUnit) {
  const toWorld = ([lon, lat]) => toWorldXZ(lon, lat, projFn, origin, metersPerUnit);

  const geom = feature.geometry;
  if (!geom) return null;
  let polygons = [];
  if (geom.type === "Polygon") polygons = [geom.coordinates];
  else if (geom.type === "MultiPolygon") polygons = geom.coordinates;
  else return null;

  const parts = [];
  for (const poly of polygons) {
    const rings = poly.map(rawRing =>
      rawRing.slice(0, -1).map(toWorld) // drop closing duplicate vertex
    );
    if (!rings[0] || rings[0].length < 3) continue;
    parts.push({ outerRing: rings[0], holeRings: rings.slice(1) });
  }
  return parts.length ? parts : null;
}

module.exports = {
  normaliseEpsg,
  makeProjector,
  makeInverseProjector,
  fromWorldXZ,
  localMetersPerWorldUnit,
  normalizeRingLongitudes,
  toWorldXZ,
  projectFeature,
};
