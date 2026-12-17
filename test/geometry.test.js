"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  polygonArea2D,
  pointInPolygon,
  ringBbox,
  centroid2D,
  expandPolygon,
  round4,
  roundPoint,
  perpendicularDistance,
  distanceToNearestSegment,
  rdpSimplify,
  simplifyRing,
  bboxClipFeatures,
} = require("../lib/geometry");

// polygonArea2D takes a ring as [[x,y], ...] pairs (not {x,z} objects -- a different
// convention than pointInPolygon/ringBbox/centroid2D below, confirmed from the source).
test("polygonArea2D: unit square has area 1, winding direction doesn't matter", () => {
  const ccw = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const cw = [[0, 0], [0, 1], [1, 1], [1, 0]];
  assert.equal(polygonArea2D(ccw), 1);
  assert.equal(polygonArea2D(cw), 1);
});

test("polygonArea2D: degenerate (collinear) ring has zero area", () => {
  assert.equal(polygonArea2D([[0, 0], [1, 0], [2, 0]]), 0);
});

test("pointInPolygon: inside/outside/on-edge for a unit square", () => {
  const square = [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }];
  assert.equal(pointInPolygon(0.5, 0.5, square), true);
  assert.equal(pointInPolygon(2, 2, square), false);
  assert.equal(pointInPolygon(-0.1, 0.5, square), false);
});

test("pointInPolygon: concave (L-shaped) polygon correctly excludes the notch", () => {
  // L-shape: full 2x2 square minus the top-right 1x1 quadrant.
  const lShape = [
    { x: 0, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 1 }, { x: 1, z: 1 }, { x: 1, z: 2 }, { x: 0, z: 2 },
  ];
  assert.equal(pointInPolygon(0.5, 0.5, lShape), true, "inside the solid part");
  assert.equal(pointInPolygon(1.5, 1.5, lShape), false, "inside the notched-out quadrant");
});

test("ringBbox: computes exact min/max over {x,z} points", () => {
  const ring = [{ x: -3, z: 5 }, { x: 4, z: -2 }, { x: 0, z: 0 }];
  assert.deepEqual(ringBbox(ring), { minX: -3, maxX: 4, minZ: -2, maxZ: 5 });
});

test("centroid2D: average of vertex positions", () => {
  const pts = [{ x: 0, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 2 }, { x: 0, z: 2 }];
  assert.deepEqual(centroid2D(pts), { x: 1, z: 1 });
});

test("round4/roundPoint: round to 4 decimal places", () => {
  assert.equal(round4(1.23456789), 1.2346);
  assert.deepEqual(roundPoint({ x: 1.00001, z: -2.99999 }), { x: 1, z: -3 });
});

test("perpendicularDistance: point directly above a horizontal segment's midpoint", () => {
  const a = { x: 0, z: 0 }, b = { x: 10, z: 0 };
  assert.equal(perpendicularDistance({ x: 5, z: 3 }, a, b), 3);
});

test("perpendicularDistance: clamps to nearest endpoint beyond the segment's extent", () => {
  const a = { x: 0, z: 0 }, b = { x: 10, z: 0 };
  // Point beyond `b`'s end -- distance should be straight-line to b, not to the infinite line.
  assert.equal(perpendicularDistance({ x: 13, z: 4 }, a, b), 5);
});

test("distanceToNearestSegment: picks the closest of several candidate segments", () => {
  const segments = [
    { a: { x: 0, z: 0 }, b: { x: 10, z: 0 } },   // distance from (5,3) is 3
    { a: { x: 0, z: 10 }, b: { x: 10, z: 10 } }, // distance from (5,3) is 7
  ];
  assert.equal(distanceToNearestSegment(5, 3, segments), 3);
});

test("rdpSimplify: collapses collinear points down to just the two endpoints", () => {
  const points = [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 2, z: 0 }, { x: 3, z: 0 }];
  const simplified = rdpSimplify(points, 0.01);
  assert.deepEqual(simplified, [{ x: 0, z: 0 }, { x: 3, z: 0 }]);
});

test("rdpSimplify: keeps a point whose deviation exceeds eps", () => {
  const points = [{ x: 0, z: 0 }, { x: 1, z: 5 }, { x: 2, z: 0 }];
  const simplified = rdpSimplify(points, 0.5);
  assert.equal(simplified.length, 3, "the spike at x=1 must survive a tight epsilon");
});

test("simplifyRing: eps<=0 or short rings are returned unchanged", () => {
  const ring = [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }];
  assert.equal(simplifyRing(ring, 0), ring);
  assert.equal(simplifyRing(ring, 10), ring, "ring.length < 5 is returned as-is regardless of eps");
});

test("simplifyRing: simplifies a closed ring with redundant collinear points, keeping it closed", () => {
  // A closed hexagon-ish ring with extra collinear points on two of its edges.
  const ring = [
    { x: 0, z: 0 }, { x: 1, z: 0 }, { x: 2, z: 0 }, // collinear run
    { x: 2, z: 2 },
    { x: 1, z: 2 }, { x: 0, z: 2 }, // collinear run
    { x: 0, z: 0 }, // explicit closing vertex
  ];
  const simplified = simplifyRing(ring, 0.01);
  assert.ok(simplified.length < ring.length, "redundant collinear points should be dropped");
  assert.deepEqual(simplified[0], simplified[simplified.length - 1], "ring must stay closed");
});

test("expandPolygon: every edge of a square moves outward by ~m", () => {
  const square = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }];
  const expanded = expandPolygon(square, 1);
  // For an axis-aligned square, expandPolygon should push each vertex diagonally outward such
  // that the perpendicular distance from any expanded vertex to the ORIGINAL nearest edge is m.
  for (const p of expanded) {
    const distToOriginalEdges = [
      perpendicularDistance(p, square[0], square[1]),
      perpendicularDistance(p, square[1], square[2]),
      perpendicularDistance(p, square[2], square[3]),
      perpendicularDistance(p, square[3], square[0]),
    ];
    assert.ok(Math.min(...distToOriginalEdges) > 0.9, "expanded vertex should sit outside the original square");
  }
});

test("bboxClipFeatures: drops a Polygon feature entirely outside the bbox", () => {
  const feature = {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [[[-50, -50], [-40, -50], [-40, -40], [-50, -40], [-50, -50]]] },
    properties: {},
  };
  const bbox = { minLon: 0, maxLon: 10, minLat: 0, maxLat: 10 };
  const out = bboxClipFeatures([feature], bbox, "test");
  assert.equal(out.length, 0);
});

test("bboxClipFeatures: keeps a Polygon feature straddling the bbox boundary", () => {
  const feature = {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [[[-5, -5], [5, -5], [5, 5], [-5, 5], [-5, -5]]] },
    properties: {},
  };
  const bbox = { minLon: 0, maxLon: 10, minLat: 0, maxLat: 10 };
  const out = bboxClipFeatures([feature], bbox, "test");
  assert.equal(out.length, 1);
});

test("bboxClipFeatures: with no bbox, returns features untouched", () => {
  const features = [{ type: "Feature", geometry: null, properties: {} }];
  assert.equal(bboxClipFeatures(features, null, "test"), features);
});
