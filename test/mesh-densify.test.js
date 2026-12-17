"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { generateInteriorPoints, triangulateDensified } = require("../lib/mesh-densify");
const { expandPolygon, polygonArea2D } = require("../lib/geometry");

function triArea(a, b, c) {
  return Math.abs((b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z)) / 2;
}

function triAreas(allPts, tileIdx) {
  const areas = [];
  for (let i = 0; i < tileIdx.length; i += 3) {
    areas.push(triArea(allPts[tileIdx[i]], allPts[tileIdx[i + 1]], allPts[tileIdx[i + 2]]));
  }
  return areas;
}

test("generateInteriorPoints: all returned points lie strictly inside the outer ring", () => {
  const square = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }];
  const points = generateInteriorPoints(square, [], 2);
  assert.ok(points.length > 0, "a 10x10 square with 2-unit spacing should produce several interior points");
  const { pointInPolygon } = require("../lib/geometry");
  for (const p of points) assert.equal(pointInPolygon(p.x, p.z, square), true);
});

test("generateInteriorPoints: excludes points that fall inside a hole", () => {
  const square = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }];
  const hole = [{ x: 3, z: 3 }, { x: 7, z: 3 }, { x: 7, z: 7 }, { x: 3, z: 7 }];
  const points = generateInteriorPoints(square, [hole], 1);
  const { pointInPolygon } = require("../lib/geometry");
  for (const p of points) assert.equal(pointInPolygon(p.x, p.z, hole), false, `point ${JSON.stringify(p)} should not fall inside the hole`);
});

test("triangulateDensified: maxShiftUnits=0 keeps every boundary vertex at its raw (unshifted) position", () => {
  const rawOuter = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }];
  const expandedOuter = expandPolygon(rawOuter, 0.5);
  const { allPts } = triangulateDensified(rawOuter, expandedOuter, [], [], 0);
  // The 4 boundary points should be present at their exact raw coordinates -- no push applied.
  for (const raw of rawOuter) {
    assert.ok(allPts.some(p => Math.abs(p.x - raw.x) < 1e-9 && Math.abs(p.z - raw.z) < 1e-9),
      `raw vertex ${JSON.stringify(raw)} should be present unshifted`);
  }
});

test("triangulateDensified: a large maxShiftUnits moves boundary vertices toward their expanded position", () => {
  const rawOuter = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }];
  const expandedOuter = expandPolygon(rawOuter, 0.5);
  const { allPts } = triangulateDensified(rawOuter, expandedOuter, [], [], 10 /* comfortably above the real shift distance */);
  for (const exp of expandedOuter) {
    assert.ok(allPts.some(p => Math.abs(p.x - exp.x) < 1e-9 && Math.abs(p.z - exp.z) < 1e-9),
      `expanded vertex ${JSON.stringify(exp)} should be reached when maxShiftUnits is not the limiting factor`);
  }
});

test("triangulateDensified: total triangulated area matches the (expanded) outer ring's area when unobstructed", () => {
  const rawOuter = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }];
  const expandedOuter = expandPolygon(rawOuter, 0.5);
  const { allPts, tileIdx } = triangulateDensified(rawOuter, expandedOuter, [], [], 10);
  const totalArea = triAreas(allPts, tileIdx).reduce((s, a) => s + a, 0);
  const expectedArea = polygonArea2D(expandedOuter.map(p => [p.x, p.z]));
  assert.ok(Math.abs(totalArea - expectedArea) < 1e-6, `expected total triangle area ~${expectedArea}, got ${totalArea}`);
});

// --- Regression test for the documented "white streak" triangle-distortion mechanism -------
//
// lib/mesh-densify.js's own header comment documents that a non-zero maxShiftUnits can badly
// distort a triangle near a FIXED interior point (measured live: a raw triangle of area 0.0010
// became 0.0820, an 84x blowup, after an unclamped boundary shift) -- and states this is what
// produced the reported "white streak" rendering artifacts. The documented fix was
// maxShiftUnits=0. However, the actual call site (lib/gltf-builders.js:198) passes
// maxShiftUnits = expandM * 6 (reintroduced later to fix a *different*, real seam-gap bug),
// which reintroduces the exact same distortion mechanism this header describes.
//
// This test reproduces it directly and asserts the documented invariant ("the boundary push
// must not badly distort a triangle near a fixed interior point") -- it is EXPECTED TO FAIL
// against today's real expandM*6 call site, and should start passing once the DEM-pipeline
// investigation documented in Limitations.md lands a real fix.
test("triangulateDensified: a fixed interior point near a shifted boundary vertex must not blow up that triangle's area (documented streak-artifact mechanism)", () => {
  const rawOuter = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }];
  const expandM = 0.025; // this pipeline's real default expandM (build_geo_tiles.js)
  const expandedOuter = expandPolygon(rawOuter, expandM);
  // A densification-grid interior point landing very close to a boundary corner is routine,
  // not a contrived edge case -- lib/mesh-densify.js's own generateInteriorPoints places a
  // regular grid with no minimum-distance-from-boundary guarantee.
  const interior = [{ x: 0.002, z: 0.002 }];

  const safe = triangulateDensified(rawOuter, expandedOuter, [], interior, 0);
  const real = triangulateDensified(rawOuter, expandedOuter, [], interior, expandM * 6); // matches gltf-builders.js's real call

  const safeAreas = triAreas(safe.allPts, safe.tileIdx);
  const realAreas = triAreas(real.allPts, real.tileIdx);
  assert.equal(safeAreas.length, realAreas.length, "maxShiftUnits must not change triangle topology, only positions");

  let worstRatio = 1;
  for (let i = 0; i < safeAreas.length; i++) {
    if (safeAreas[i] < 1e-6) continue; // skip near-zero-area baseline triangles (ratio is meaningless)
    const ratio = realAreas[i] / safeAreas[i];
    if (ratio > worstRatio) worstRatio = ratio;
  }
  assert.ok(worstRatio < 3,
    `a triangle blew up ${worstRatio.toFixed(2)}x in area after the boundary push -- this is the documented ` +
    `"white streak" distortion mechanism (lib/mesh-densify.js header comment), reproduced via the real ` +
    `expandM*6 maxShiftUnits value gltf-builders.js actually passes`);
});
