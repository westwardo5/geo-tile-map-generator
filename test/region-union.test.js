"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { unionRegionParts } = require("../lib/region-union");
const { polygonArea2D, pointInPolygon } = require("../lib/geometry");

test("unionRegionParts: a single-part region passes through unchanged (partIdx 0)", () => {
  const parts = [{ id: "r1", outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] }];
  const result = unionRegionParts(parts);
  assert.equal(result.length, 1);
  assert.equal(result[0].partIdx, 0);
  assert.deepEqual(result[0].outerRing, parts[0].outerRing);
});

// The core bug this module exists to fix, per its own header: dissolveSmallRegions CONCATENATES
// touching source polygons under one region id rather than geometrically unioning them, so two
// parts sharing an id can be genuinely touching -- this must collapse into ONE contiguous shape.
test("unionRegionParts: two touching same-id parts collapse into one contiguous shape", () => {
  const parts = [
    { id: "r1", outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] },
    { id: "r1", outerRing: [{ x: 1, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 1 }, { x: 1, z: 1 }], holeRings: [] },
  ];
  const result = unionRegionParts(parts);
  assert.equal(result.length, 1, "two touching parts sharing an id must union into a single output part");
  const area = polygonArea2D(result[0].outerRing.map(p => [p.x, p.z]));
  assert.ok(Math.abs(area - 2) < 1e-6, `unioned area should be the full 1x2 rectangle (2), got ${area}`);
  // The shared internal edge (x=1) must be gone -- the point (1, 0.5) should now be strictly
  // interior to the unioned shape, not sitting on a boundary between two separate parts.
  assert.equal(pointInPolygon(1, 0.5, result[0].outerRing), true);
});

test("unionRegionParts: two genuinely disjoint same-id parts (islands/exclaves) stay separate", () => {
  const parts = [
    { id: "r1", outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] },
    { id: "r1", outerRing: [{ x: 100, z: 100 }, { x: 101, z: 100 }, { x: 101, z: 101 }, { x: 100, z: 101 }], holeRings: [] },
  ];
  const result = unionRegionParts(parts);
  assert.equal(result.length, 2, "disjoint islands sharing an id must remain two separate real parts");
  const ids = result.map(r => r.id);
  assert.deepEqual(ids, ["r1", "r1"]);
});

test("unionRegionParts: extra fields (name/countryCode/isSea) are preserved on the output", () => {
  const parts = [
    { id: "r1", name: "Test Region", countryCode: "xx", isSea: false, outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] },
  ];
  const result = unionRegionParts(parts);
  assert.equal(result[0].name, "Test Region");
  assert.equal(result[0].countryCode, "xx");
  assert.equal(result[0].isSea, false);
});

test("unionRegionParts: different region ids never get merged with each other", () => {
  const parts = [
    { id: "r1", outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] },
    { id: "r2", outerRing: [{ x: 1, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 1 }, { x: 1, z: 1 }], holeRings: [] },
  ];
  const result = unionRegionParts(parts);
  assert.equal(result.length, 2);
  assert.deepEqual(result.map(r => r.id).sort(), ["r1", "r2"]);
});
