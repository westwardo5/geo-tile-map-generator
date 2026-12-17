"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  normaliseEpsg,
  makeProjector,
  makeInverseProjector,
  fromWorldXZ,
  localMetersPerWorldUnit,
  normalizeRingLongitudes,
  toWorldXZ,
  projectFeature,
} = require("../lib/projection");

test("normaliseEpsg: accepts EPSG:XXXX, bare number, and OGC URN forms", () => {
  assert.equal(normaliseEpsg("EPSG:3035"), "EPSG:3035");
  assert.equal(normaliseEpsg("3035"), "EPSG:3035");
  assert.equal(normaliseEpsg("urn:ogc:def:crs:EPSG::3035"), "EPSG:3035");
});

test("makeProjector: WGS84 passthrough returns lon/lat unchanged", () => {
  const proj = makeProjector("WGS84");
  assert.deepEqual(proj(12.5, 48.2), [12.5, 48.2]);
});

// Regression test for the "confirmed live: proj4 2.20.9 returns NaN for a bare +proj=mill"
// bug documented in lib/projection.js's completeRawProjString comment -- a raw proj4 string
// omitting lon_0/x_0/y_0 must still project to finite numbers, not NaN.
test("makeProjector: a bare raw proj4 string (no lon_0/x_0/y_0) does not produce NaN", () => {
  const proj = makeProjector("+proj=mill");
  const [e, n] = proj(0, 0);
  assert.ok(Number.isFinite(e), `expected finite easting, got ${e}`);
  assert.ok(Number.isFinite(n), `expected finite northing, got ${n}`);
});

test("makeProjector: EPSG code tier resolves and projects to finite coordinates", () => {
  const proj = makeProjector("EPSG:3035"); // Lambert Azimuthal Equal-Area, this pipeline's default
  const [e, n] = proj(10, 50);
  assert.ok(Number.isFinite(e) && Number.isFinite(n));
});

test("makeProjector/makeInverseProjector: forward then inverse round-trips within a small epsilon", () => {
  const fwd = makeProjector("+proj=mill");
  const inv = makeInverseProjector("+proj=mill");
  const [lon, lat] = [13.4, 52.5]; // Berlin-ish
  const [e, n] = fwd(lon, lat);
  const [lon2, lat2] = inv(e, n);
  assert.ok(Math.abs(lon - lon2) < 1e-6, `lon round-trip: ${lon} vs ${lon2}`);
  assert.ok(Math.abs(lat - lat2) < 1e-6, `lat round-trip: ${lat} vs ${lat2}`);
});

test("makeInverseProjector: WGS84 passthrough is also identity", () => {
  const inv = makeInverseProjector("WGS84");
  assert.deepEqual(inv(12.5, 48.2), [12.5, 48.2]);
});

test("toWorldXZ/fromWorldXZ: round-trips a point through the world-unit frame", () => {
  const projFn = makeProjector("+proj=mill");
  const invProjFn = makeInverseProjector("+proj=mill");
  const origin = { e: 0, n: 0, maxE: 2000000 };
  const metersPerUnit = 8000;

  const lon = 15.0, lat = 47.0;
  const { x, z } = toWorldXZ(lon, lat, projFn, origin, metersPerUnit);
  const { lon: lon2, lat: lat2 } = fromWorldXZ(x, z, invProjFn, origin, metersPerUnit);
  assert.ok(Math.abs(lon - lon2) < 1e-6, `lon round-trip: ${lon} vs ${lon2}`);
  assert.ok(Math.abs(lat - lat2) < 1e-6, `lat round-trip: ${lat} vs ${lat2}`);
});

test("localMetersPerWorldUnit: at the equator with identity projection and metersPerUnit=1, returns ~real meters-per-degree", () => {
  const identity = (lon, lat) => [lon, lat];
  const scale = localMetersPerWorldUnit(0, 0, identity, 1);
  // ~111320 m/degree at the equator (mean-Earth-radius approximation, see module comment).
  assert.ok(Math.abs(scale - 111320) < 500, `expected ~111320, got ${scale}`);
});

test("localMetersPerWorldUnit: shrinks moving toward the pole (east-west compresses with cos(lat))", () => {
  const identity = (lon, lat) => [lon, lat];
  const atEquator = localMetersPerWorldUnit(0, 0, identity, 1);
  const at60 = localMetersPerWorldUnit(0, 60, identity, 1);
  assert.ok(at60 < atEquator, "meters-per-degree (geometric mean) should be smaller at high latitude");
});

test("normalizeRingLongitudes: unwraps an antimeridian-crossing ring into a continuous range", () => {
  const coords = [[170, 10], [-170, 10], [-160, 10]];
  const out = normalizeRingLongitudes(coords);
  assert.equal(out[0][0], 170);
  assert.equal(out[1][0], 190, "-170 should be unwrapped to 190 to stay within 180 of the previous point");
  assert.equal(out[2][0], 200);
});

test("normalizeRingLongitudes: empty input returns empty output", () => {
  assert.deepEqual(normalizeRingLongitudes([]), []);
});

test("projectFeature: projects a Polygon feature and drops the closing duplicate vertex", () => {
  const projFn = makeProjector("WGS84");
  const origin = { e: 0, n: 0, maxE: 0 };
  const feature = {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] },
    properties: {},
  };
  const parts = projectFeature(feature, projFn, origin, 1);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].outerRing.length, 4, "closing duplicate vertex must be dropped");
  assert.equal(parts[0].holeRings.length, 0);
});

test("projectFeature: returns null for a non-polygon geometry", () => {
  const projFn = makeProjector("WGS84");
  const origin = { e: 0, n: 0, maxE: 0 };
  const feature = { type: "Feature", geometry: { type: "Point", coordinates: [0, 0] }, properties: {} };
  assert.equal(projectFeature(feature, projFn, origin, 1), null);
});
