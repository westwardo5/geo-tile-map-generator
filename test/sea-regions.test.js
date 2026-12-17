"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const polyClip = require("polygon-clipping");
const { clipOpAllParts, clipPartsToRect } = require("../lib/sea-regions");
const { polygonArea2D } = require("../lib/geometry");

// deriveSeaRegionParts itself does live network fetches (Natural Earth marine polygons) and is
// deliberately NOT covered here -- see the plan's "remaining module coverage" note on
// fixture-based tests for I/O modules. clipOpAllParts/clipPartsToRect are the pure geometry
// pieces of this module and are fully testable.

test("clipOpAllParts: with no otherRings, returns subjectParts unchanged (early return)", () => {
  const subjectParts = [{ outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] }];
  assert.equal(clipOpAllParts(polyClip.difference, subjectParts, []), subjectParts);
});

test("clipOpAllParts: difference removes the overlapping area between two squares", () => {
  const subject = [{ outerRing: [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }], holeRings: [] }];
  const other = [{ x: 5, z: 5 }, { x: 15, z: 5 }, { x: 15, z: 15 }, { x: 5, z: 15 }]; // overlaps the top-right quadrant
  const result = clipOpAllParts(polyClip.difference, subject, [other]);
  assert.equal(result.length, 1);
  const area = polygonArea2D(result[0].outerRing.map(p => [p.x, p.z]));
  // 10x10 square (100) minus its 5x5 overlap with the other square (25) = 75.
  assert.ok(Math.abs(area - 75) < 1e-6, `expected area ~75, got ${area}`);
});

// Regression-relevant: this module's own header comment documents a real, previously-shipped
// bug where subtracting an island fully surrounded by a sea polygon flattened the resulting
// HOLE into a separate top-level polygon (a phantom water tile shaped like the excluded
// island). Confirms the fix -- holes come back as `holeRings`, not additional output parts.
test("clipOpAllParts: an island fully inside the subject becomes a HOLE, not a separate output part", () => {
  const subject = [{ outerRing: [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }], holeRings: [] }];
  const island = [{ x: 4, z: 4 }, { x: 6, z: 4 }, { x: 6, z: 6 }, { x: 4, z: 6 }]; // fully interior
  const result = clipOpAllParts(polyClip.difference, subject, [island]);
  assert.equal(result.length, 1, "must stay ONE output part, not split into subject + phantom island polygon");
  assert.equal(result[0].holeRings.length, 1, "the island must appear as a hole");
  const holeArea = polygonArea2D(result[0].holeRings[0].map(p => [p.x, p.z]));
  assert.ok(Math.abs(holeArea - 4) < 1e-6, `expected hole area ~4, got ${holeArea}`);
});

test("clipOpAllParts: an operation that throws is caught and returns an empty array", () => {
  const throwing = () => { throw new Error("simulated polyClip failure"); };
  const subject = [{ outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] }];
  assert.deepEqual(clipOpAllParts(throwing, subject, [[{ x: 0, z: 0 }]]), []);
});

test("clipPartsToRect: with no bounds, returns parts unchanged", () => {
  const parts = [{ outerRing: [{ x: 0, z: 0 }], holeRings: [] }];
  assert.equal(clipPartsToRect(parts, null), parts);
});

test("clipPartsToRect: a part fully inside the bounds passes through untouched (fast path)", () => {
  const part = { outerRing: [{ x: 1, z: 1 }, { x: 2, z: 1 }, { x: 2, z: 2 }, { x: 1, z: 2 }], holeRings: [] };
  const bounds = { minX: 0, maxX: 10, minZ: 0, maxZ: 10 };
  const result = clipPartsToRect([part], bounds);
  assert.equal(result.length, 1);
  assert.equal(result[0], part, "fully-inside part should be the exact same object, not a re-derived copy");
});

test("clipPartsToRect: a part straddling the boundary gets truncated to the rectangle", () => {
  const part = { outerRing: [{ x: -5, z: -5 }, { x: 5, z: -5 }, { x: 5, z: 5 }, { x: -5, z: 5 }], holeRings: [], id: "r1" };
  const bounds = { minX: 0, maxX: 10, minZ: 0, maxZ: 10 };
  const result = clipPartsToRect([part], bounds);
  assert.equal(result.length, 1);
  const area = polygonArea2D(result[0].outerRing.map(p => [p.x, p.z]));
  assert.ok(Math.abs(area - 25) < 1e-6, `expected the 5x5 overlap area, got ${area}`);
  assert.equal(result[0].id, "r1", "extra fields must be preserved on the clipped output");
});

test("clipPartsToRect: a razor-thin sliver fragment below the area threshold is dropped", () => {
  // A part that just barely clips the rectangle's corner, producing a near-zero-area sliver.
  const part = { outerRing: [{ x: 9.9999, z: 9.9999 }, { x: 10.001, z: 9.9999 }, { x: 10.001, z: 10.001 }, { x: 9.9999, z: 10.001 }], holeRings: [] };
  const bounds = { minX: 0, maxX: 10, minZ: 0, maxZ: 10 };
  const result = clipPartsToRect([part], bounds);
  assert.equal(result.length, 0, "a sliver below MIN_FRAGMENT_AREA must be dropped, not kept as a degenerate tile");
});
