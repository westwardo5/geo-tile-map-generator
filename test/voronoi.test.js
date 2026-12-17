"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  mulberry32,
  hashStringToSeed,
  clipHalfPlane,
  voronoiCell,
  generateSeeds,
  generateAnchoredSeeds,
  toClipRing,
  clipVoronoiToRegion,
} = require("../lib/voronoi");
const { polygonArea2D, pointInPolygon } = require("../lib/geometry");

test("mulberry32: same seed produces an identical, deterministic sequence", () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  const seqA = [a(), a(), a()];
  const seqB = [b(), b(), b()];
  assert.deepEqual(seqA, seqB);
  for (const v of seqA) {
    assert.ok(v >= 0 && v < 1, "value must be in [0,1)");
  }
});

test("mulberry32: different seeds produce different sequences", () => {
  const a = mulberry32(1)();
  const b = mulberry32(2)();
  assert.notEqual(a, b);
});

test("hashStringToSeed: deterministic for the same string", () => {
  assert.equal(hashStringToSeed("region_gb_greater_london"), hashStringToSeed("region_gb_greater_london"));
});

test("hashStringToSeed: different strings produce different hashes", () => {
  assert.notEqual(hashStringToSeed("region_a"), hashStringToSeed("region_b"));
});

test("clipHalfPlane: clips a square to the left half of a vertical line", () => {
  const square = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
  // Half-plane: n=(1,0), c=5 keeps points where x*1 <= 5 -- i.e. the left half.
  const clipped = clipHalfPlane(square, { x: 1, y: 0 }, 5);
  for (const p of clipped) assert.ok(p.x <= 5.0001);
  // Result should span x in [0,5] -- check both extremes are present.
  const xs = clipped.map(p => p.x);
  assert.ok(Math.min(...xs) <= 0.0001);
  assert.ok(Math.max(...xs) >= 4.9999);
});

test("voronoiCell: two equal-weight seeds split the bbox exactly at the perpendicular bisector", () => {
  const seed = { x: 0, y: 0 };
  const other = { x: 10, y: 0 };
  const bbox = { minX: -10, maxX: 10, minZ: -10, maxZ: 10 };
  const cell = voronoiCell(seed, [other], bbox);
  // Bisector of (0,0)-(10,0) is the vertical line x=5 -- every point in seed's cell must be <= 5.
  for (const p of cell) assert.ok(p.x <= 5.0001);
});

test("voronoiCell: weight=0 for both seeds reproduces the plain unweighted bisector", () => {
  const seed = { x: 0, y: 0, weight: 0 };
  const other = { x: 10, y: 0, weight: 0 };
  const bbox = { minX: -10, maxX: 10, minZ: -10, maxZ: 10 };
  const cell = voronoiCell(seed, [other], bbox);
  const xs = cell.map(p => p.x);
  assert.ok(Math.max(...xs) <= 5.0001 && Math.max(...xs) >= 4.9999);
});

test("voronoiCell: a heavier seed's cell bulges outward past the unweighted bisector", () => {
  const seed = { x: 0, y: 0, weight: 4 };
  const other = { x: 10, y: 0, weight: 0 };
  const bbox = { minX: -10, maxX: 10, minZ: -10, maxZ: 10 };
  const cell = voronoiCell(seed, [other], bbox);
  const maxX = Math.max(...cell.map(p => p.x));
  assert.ok(maxX > 5.0001, "heavier seed should claim more than the plain bisector half");
});

test("generateSeeds: returns `count` points, all inside the region ring, deterministic for a fixed seed", () => {
  const ring = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }];
  const rngA = mulberry32(hashStringToSeed("test_region"));
  const seedsA = generateSeeds(ring, [], "test_region", 5, { rng: rngA });
  assert.equal(seedsA.length, 5);
  for (const s of seedsA) assert.equal(pointInPolygon(s.x, s.z, ring), true);

  const rngB = mulberry32(hashStringToSeed("test_region"));
  const seedsB = generateSeeds(ring, [], "test_region", 5, { rng: rngB });
  assert.deepEqual(seedsA, seedsB, "same seeded rng must reproduce identical seed positions");
});

test("generateSeeds: count<=0 returns an empty array", () => {
  const ring = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }];
  assert.deepEqual(generateSeeds(ring, [], "r", 0), []);
});

test("generateAnchoredSeeds: real anchors are kept at their exact position and marked isAnchor", () => {
  const ring = [{ x: 0, z: 0 }, { x: 20, z: 0 }, { x: 20, z: 20 }, { x: 0, z: 20 }];
  const anchors = [{ x: 5, z: 5, weight: 1, name: "Capital", popMax: 1000000 }];
  const rng = mulberry32(hashStringToSeed("r"));
  const seeds = generateAnchoredSeeds(ring, [], "r", 6, anchors, 0.5, rng);
  const anchorSeeds = seeds.filter(s => s.isAnchor);
  assert.equal(anchorSeeds.length, 1);
  assert.equal(anchorSeeds[0].x, 5);
  assert.equal(anchorSeeds[0].z, 5);
  assert.ok(seeds.length <= 6);
});

test("clipVoronoiToRegion: a cell fully covering the region returns the region's own shape (same area)", () => {
  const bigCell = [{ x: -10, z: -10 }, { x: 10, z: -10 }, { x: 10, z: 10 }, { x: -10, z: 10 }];
  const region = [{ x: 0, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 2 }, { x: 0, z: 2 }];
  const fragments = clipVoronoiToRegion(bigCell, region, []);
  assert.equal(fragments.length, 1);
  const area = polygonArea2D(fragments[0].outerRing.map(p => [p.x, p.z]));
  assert.ok(Math.abs(area - 4) < 1e-6, `expected area ~4, got ${area}`);
});

test("clipVoronoiToRegion: a cell entirely outside the region returns no fragments", () => {
  const farCell = [{ x: 100, z: 100 }, { x: 110, z: 100 }, { x: 110, z: 110 }, { x: 100, z: 110 }];
  const region = [{ x: 0, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 2 }, { x: 0, z: 2 }];
  const fragments = clipVoronoiToRegion(farCell, region, []);
  assert.equal(fragments.length, 0);
});

test("clipVoronoiToRegion: subtracts a hole from the intersection", () => {
  const bigCell = [{ x: -10, z: -10 }, { x: 10, z: -10 }, { x: 10, z: 10 }, { x: -10, z: 10 }];
  const region = [{ x: 0, z: 0 }, { x: 4, z: 0 }, { x: 4, z: 4 }, { x: 0, z: 4 }];
  const hole = [{ x: 1, z: 1 }, { x: 2, z: 1 }, { x: 2, z: 2 }, { x: 1, z: 2 }]; // area 1
  const fragments = clipVoronoiToRegion(bigCell, region, [hole]);
  assert.equal(fragments.length, 1);
  const outerArea = polygonArea2D(fragments[0].outerRing.map(p => [p.x, p.z]));
  assert.ok(Math.abs(outerArea - 16) < 1e-6);
  assert.equal(fragments[0].holeRings.length, 1);
});

test("toClipRing: closes an open ring by repeating the first point", () => {
  const pts = [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }];
  const ring = toClipRing(pts);
  assert.equal(ring.length, 4);
  assert.deepEqual(ring[0], ring[3]);
});
