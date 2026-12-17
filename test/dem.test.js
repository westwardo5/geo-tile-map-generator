"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { sampleElevation } = require("../lib/dem");

// Builds a synthetic demWindow (bypassing the real network/file I/O in loadDemWindow, which
// this test suite deliberately doesn't cover -- see the plan's "remaining module coverage"
// note: real I/O modules need fixture-based tests, not plain unit tests like this one).
function makeWindow(raster, winWidth, winHeight, originLon = 0, originLat = 0, pxSizeLon = 1, pxSizeLat = 1) {
  return { raster, winWidth, winHeight, originLon, originLat, pxSizeLon, pxSizeLat };
}

test("sampleElevation: exact grid point returns the exact raster value", () => {
  // 2x2 raster, values 10/20/30/40 (row-major, y then x).
  const win = makeWindow(new Float32Array([10, 20, 30, 40]), 2, 2);
  assert.equal(sampleElevation(win, 0, 0), 10, "(lon=originLon, lat=originLat) is pixel (0,0)");
});

test("sampleElevation: bilinear interpolation at the exact midpoint of 4 known corners", () => {
  const win = makeWindow(new Float32Array([0, 10, 20, 30]), 2, 2);
  // Midpoint between all 4 corners (fx=0.5, fy=0.5) should average all 4 values: (0+10+20+30)/4 = 15.
  const midLon = win.originLon + win.pxSizeLon * 0.5;
  const midLat = win.originLat - win.pxSizeLat * 0.5; // lat decreases as fy increases
  assert.equal(sampleElevation(win, midLon, midLat), 15);
});

test("sampleElevation: interpolates linearly along a single axis", () => {
  // 2x2 raster where both rows share the same per-column values (100, 200) -- isolates
  // horizontal-axis interpolation from vertical. Query exactly a quarter of the way across.
  const win = makeWindow(new Float32Array([100, 200, 100, 200]), 2, 2);
  const lon = win.originLon + win.pxSizeLon * 0.25;
  assert.equal(sampleElevation(win, lon, win.originLat), 125);
});

test("sampleElevation: clamps out-of-window coordinates to the nearest edge instead of extrapolating", () => {
  const win = makeWindow(new Float32Array([10, 20, 30, 40]), 2, 2);
  const farOutside = sampleElevation(win, -1000, 1000); // way beyond the window in both axes
  assert.ok(Number.isFinite(farOutside), "must not return NaN/Infinity for an out-of-window query");
  assert.equal(farOutside, 10, "should clamp to the (0,0) corner value");
});

// Known gap, not exercised by any currently-shipped data source: the `winHeight - 1.001` /
// `winWidth - 1.001` clamp formula assumes there's always a second row/column to interpolate
// toward (see e.g. lib/dem.js's `Math.min(winHeight - 1.001, fy)`). For winHeight/winWidth === 1
// that formula produces a negative bound the outer Math.max(0, ...) clamps back up to 0, then
// still attempts to read row/col index 1 -- one past the single valid row/column -- yielding
// `undefined` from the typed array and NaN out of the bilinear blend. loadDemWindow's own
// marginDeg padding (0.5 default) combined with real ETOPO resolution (>=60px/degree) makes this
// unreachable for any live-fetched window, but the module's own header comment allows a
// manually-supplied local raster crop, which COULD be this thin -- not a theoretical
// impossibility, just not something any currently-shipped source produces. Logged here rather
// than silently omitted; fixing sampleElevation's clamp to handle winHeight/winWidth === 1 is a
// real, narrow follow-up, out of scope for the DEM interior-hole/streak investigation this test
// suite exists to support (no evidence any real scenario's DEM window is ever this thin).
test("sampleElevation: KNOWN GAP -- a 1-row or 1-column window returns NaN instead of the single available value", () => {
  const oneRow = makeWindow(new Float32Array([42]), 1, 1);
  assert.equal(Number.isNaN(sampleElevation(oneRow, 0, 0)), true,
    "documents current (buggy) behavior -- update this test if/when sampleElevation is fixed to handle winHeight/winWidth === 1");
});
