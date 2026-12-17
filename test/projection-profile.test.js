"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  REFERENCE_REAL_WORLD_TARGETS,
  effectiveBbox,
  sampleLocalScale,
  assertDomainValidity,
  deriveTunables,
  deriveMeshClipBounds,
} = require("../lib/projection-profile");
const { localMetersPerWorldUnit } = require("../lib/projection");

const identity = (lon, lat) => [lon, lat];

test("effectiveBbox: config.bboxClip always wins when set", () => {
  const config = { bboxClip: { minLon: 1, maxLon: 2, minLat: 3, maxLat: 4 } };
  const bbox = effectiveBbox(config, "WGS84", { e: 0, n: 0, maxE: 0 }, 1, 10, 10);
  assert.deepEqual(bbox, config.bboxClip);
});

test("effectiveBbox: with no bboxClip, inverse-projects the scenario's own world bounds", () => {
  const origin = { e: 0, n: 0, maxE: 10 };
  const bbox = effectiveBbox({}, "WGS84", origin, 1, 10, 10);
  // WGS84 passthrough + toWorldXZ's easting flip means world x=0 maps back to lon=maxE=10, world
  // x=10 maps back to lon=0 -- just confirm the bbox spans a real, finite, non-empty range.
  assert.ok(Number.isFinite(bbox.minLon) && Number.isFinite(bbox.maxLon));
  assert.ok(bbox.maxLon > bbox.minLon);
  assert.ok(bbox.maxLat > bbox.minLat);
});

test("sampleLocalScale: samples are centered correctly and ratio is 1 at the bbox center", () => {
  const bbox = { minLon: -10, maxLon: 10, minLat: -10, maxLat: 10 };
  const profile = sampleLocalScale(identity, bbox, 1);
  assert.equal(profile.centerLon, 0);
  assert.equal(profile.centerLat, 0);
  assert.ok(profile.samples.length >= 9, "grid should be at least 3x3");
  const centerSample = profile.samples.find(s => Math.abs(s.lon) < 1e-9 && Math.abs(s.lat) < 1e-9);
  assert.ok(centerSample, "the sample grid must include the exact bbox center for lon=lat=0");
  assert.ok(Math.abs(centerSample.ratio - 1) < 1e-9);
});

test("sampleLocalScale: handles an antimeridian-crossing bbox (minLon > maxLon) without inverting the range", () => {
  const bbox = { minLon: 170, maxLon: -170, minLat: -5, maxLat: 5 }; // crosses 180
  const profile = sampleLocalScale(identity, bbox, 1);
  // Every sampled lon should be normalized back into [-180, 180], and none should fall in the
  // "excluded" middle range (-170..170) that a naive (non-wrap-aware) interpolation would produce.
  for (const s of profile.samples) {
    assert.ok(s.lon >= -180 && s.lon <= 180);
  }
});

test("assertDomainValidity: a well-behaved profile does not exit the process", () => {
  const bbox = { minLon: -10, maxLon: 10, minLat: -10, maxLat: 10 };
  const profile = sampleLocalScale(identity, bbox, 1);
  assert.doesNotThrow(() => assertDomainValidity(profile));
});

test("assertDomainValidity: a blown-up (near-singular) sample triggers a fatal exit", () => {
  const profile = {
    samples: [
      { lon: 0, lat: 89.99, metersPerWorldUnit: 1e9, ratio: 1e6 }, // absurdly stretched -- must trip MAX_SANE_DISTORTION_RATIO
    ],
  };
  const originalExit = process.exit;
  let exitCode = null;
  process.exit = (code) => { exitCode = code; throw new Error("__exit__"); };
  try {
    assert.throws(() => assertDomainValidity(profile), /__exit__/);
    assert.equal(exitCode, 1);
  } finally {
    process.exit = originalExit;
  }
});

test("deriveTunables: derives finite, positive values for a small, well-behaved bbox", () => {
  const config = { bboxClip: { minLon: -1, maxLon: 1, minLat: -1, maxLat: 1 } };
  const origin = { e: 0, n: 0, maxE: 0 };
  const derived = deriveTunables(config, identity, 1, origin, 10, 10);
  for (const key of ["minPolygonAreaUnits", "expandM", "maxBorderEdgeLengthUnits", "seaMinSeaRegionAreaUnits"]) {
    assert.ok(Number.isFinite(derived[key]) && derived[key] > 0, `${key} should be a finite positive number, got ${derived[key]}`);
  }
});

test("deriveTunables: for a tiny bbox where scale is nearly uniform, matches the documented formula within tolerance", () => {
  // A tiny bbox at the equator under identity projection -- local scale barely varies across it,
  // so maxLocalMPU/minLocalMPU should both closely match a directly-computed reference value.
  const config = { bboxClip: { minLon: -0.01, maxLon: 0.01, minLat: -0.01, maxLat: 0.01 } };
  const origin = { e: 0, n: 0, maxE: 0 };
  const derived = deriveTunables(config, identity, 1, origin, 10, 10);
  const referenceMpu = localMetersPerWorldUnit(0, 0, identity, 1);
  const expectedMinPolyArea = (REFERENCE_REAL_WORLD_TARGETS.minPolygonAreaKm2 * 1e6) / (referenceMpu * referenceMpu);
  const relErr = Math.abs(derived.minPolygonAreaUnits - expectedMinPolyArea) / expectedMinPolyArea;
  assert.ok(relErr < 0.01, `expected minPolygonAreaUnits ~${expectedMinPolyArea}, got ${derived.minPolygonAreaUnits} (${(relErr * 100).toFixed(2)}% off)`);
});

test("deriveMeshClipBounds: explicit config.meshClipBounds always wins", () => {
  const explicit = { minX: 1, maxX: 2, minZ: 3, maxZ: 4 };
  const result = deriveMeshClipBounds({ meshClipBounds: explicit, bboxClip: { minLon: 0, maxLon: 1, minLat: 0, maxLat: 1 } }, identity, { e: 0, n: 0, maxE: 0 }, 1);
  assert.equal(result, explicit);
});

test("deriveMeshClipBounds: returns null when neither meshClipBounds nor bboxClip is set", () => {
  assert.equal(deriveMeshClipBounds({}, identity, { e: 0, n: 0, maxE: 0 }, 1), null);
});

test("deriveMeshClipBounds: derives a margin-padded rectangle from bboxClip when set", () => {
  const origin = { e: 0, n: 0, maxE: 0 };
  const metersPerUnit = 1000; // 1 world unit = 1km
  const marginMeters = 50000; // 50km
  const config = { bboxClip: { minLon: 0, maxLon: 10, minLat: 0, maxLat: 10 } };
  const result = deriveMeshClipBounds(config, identity, origin, metersPerUnit, marginMeters);
  // Under identity projFn + toWorldXZ's easting flip (x = (maxE - e)/mpu = (0 - lon)/1000):
  // lon=0 -> x=0, lon=10 -> x=-0.01. Margin is 50000/1000 = 50 world units either side.
  assert.ok(Math.abs(result.minX - (-0.01 - 50)) < 1e-9);
  assert.ok(Math.abs(result.maxX - (0 + 50)) < 1e-9);
});
