"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  edgeKey,
  buildTileEdgeMap,
  computeAdjacency,
  buildProvinceBorderEdges,
  buildRegionOutlineBorderEdges,
  computeRegionAdjacencyWeights,
} = require("../lib/adjacency");

test("edgeKey: order-independent (same key regardless of which endpoint is passed first)", () => {
  const k1 = edgeKey(0, 0, 1, 1);
  const k2 = edgeKey(1, 1, 0, 0);
  assert.equal(k1, k2);
});

test("edgeKey: different edges produce different keys", () => {
  assert.notEqual(edgeKey(0, 0, 1, 1), edgeKey(0, 0, 2, 2));
});

// Two unit-square tiles sharing the edge x=1 (tileA: [0,0]-[1,1], tileB: [1,0]-[2,1]).
function twoAdjacentTiles(regionIdA, regionIdB) {
  const tileA = {
    id: "tileA", regionId: regionIdA,
    _polygon: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }],
  };
  const tileB = {
    id: "tileB", regionId: regionIdB,
    _polygon: [{ x: 1, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 1 }, { x: 1, z: 1 }],
  };
  return [tileA, tileB];
}

test("buildTileEdgeMap: the shared edge between two adjacent tiles registers both tile ids", () => {
  const tiles = twoAdjacentTiles("r1", "r1");
  const edgeMap = buildTileEdgeMap(tiles);
  const sharedKey = edgeKey(1, 0, 1, 1);
  const shared = edgeMap.get(sharedKey);
  assert.ok(shared, "shared edge must be present in the map");
  assert.deepEqual(shared.tileIds.sort(), ["tileA", "tileB"]);
});

test("buildTileEdgeMap: a true outer-boundary edge is only claimed by one tile", () => {
  const tiles = twoAdjacentTiles("r1", "r1");
  const edgeMap = buildTileEdgeMap(tiles);
  const outerKey = edgeKey(0, 0, 1, 0); // tileA's own outer edge, not shared with tileB
  assert.equal(edgeMap.get(outerKey).tileIds.length, 1);
});

test("computeAdjacency: two tiles sharing an edge become mutual neighbors", () => {
  const tiles = twoAdjacentTiles("r1", "r1");
  const { neighbors } = computeAdjacency(tiles);
  assert.ok(neighbors.tileA.has("tileB"));
  assert.ok(neighbors.tileB.has("tileA"));
});

test("buildProvinceBorderEdges: includes an edge shared by two tiles of the SAME region", () => {
  const tiles = twoAdjacentTiles("r1", "r1");
  const edges = buildProvinceBorderEdges(tiles);
  assert.equal(edges.length, 1);
});

test("buildProvinceBorderEdges: excludes an edge shared by tiles of DIFFERENT regions", () => {
  const tiles = twoAdjacentTiles("r1", "r2");
  const edges = buildProvinceBorderEdges(tiles);
  assert.equal(edges.length, 0, "cross-region edges belong to buildRegionOutlineBorderEdges, not this function");
});

test("buildRegionOutlineBorderEdges: an edge shared by two DIFFERENT regions' outlines is a border", () => {
  const regionParts = [
    { id: "r1", outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] },
    { id: "r2", outerRing: [{ x: 1, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 1 }, { x: 1, z: 1 }], holeRings: [] },
  ];
  const edges = buildRegionOutlineBorderEdges(regionParts);
  assert.equal(edges.length, 1);
});

test("buildRegionOutlineBorderEdges: two touching parts of the SAME region produce no internal border (unioned away)", () => {
  const regionParts = [
    { id: "r1", outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] },
    { id: "r1", outerRing: [{ x: 1, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 1 }, { x: 1, z: 1 }], holeRings: [] },
  ];
  const edges = buildRegionOutlineBorderEdges(regionParts);
  assert.equal(edges.length, 0, "unionRegionParts should merge the two same-id touching parts, removing the shared internal edge");
});

test("buildRegionOutlineBorderEdges: a single isolated region produces no border edges at all", () => {
  const regionParts = [
    { id: "r1", outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] },
  ];
  const edges = buildRegionOutlineBorderEdges(regionParts);
  assert.equal(edges.length, 0);
});

test("computeRegionAdjacencyWeights: two touching parts register the shared edge's length symmetrically", () => {
  const regionParts = [
    { id: "r1", outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] },
    { id: "r2", outerRing: [{ x: 1, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 1 }, { x: 1, z: 1 }], holeRings: [] },
  ];
  const weights = computeRegionAdjacencyWeights(regionParts);
  assert.equal(weights.get("r1").get("r2"), 1, "shared edge from (1,0) to (1,1) has length 1");
  assert.equal(weights.get("r2").get("r1"), 1, "weight must be symmetric");
});

test("computeRegionAdjacencyWeights: a region with no touching neighbor has no entry", () => {
  const regionParts = [
    { id: "r1", outerRing: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }], holeRings: [] },
  ];
  const weights = computeRegionAdjacencyWeights(regionParts);
  assert.equal(weights.has("r1"), false);
});
