// lib/dem.js — DEM (Digital Elevation Model) raster access for the demElevation feature.
// Streams a windowed read of the configured
// raster rather than loading the whole global file: confirmed live 2026-07-30 that ETOPO
// 2022's global GeoTIFFs are internally tiled (256x256) with server-side byte-range support,
// so geotiff.js's fromUrl() only fetches the tiles overlapping the requested window -- a
// europe_ne_admin1-sized window (67deg x 44deg) read in ~6s and decoded to ~40MB, not the
// full 456MB file. `source` may be an http(s) URL (streamed) or a local file path (for a
// manually-acquired regional crop, e.g. a future SRTM/Copernicus source for city-scale
// scenarios).

"use strict";

const GeoTIFF = require("geotiff");

function isUrl(source) {
  return /^https?:\/\//i.test(source);
}

// Loads a windowed DEM read covering bboxLonLat (+ marginDeg on each side, so bilinear
// sampling never runs off the loaded window's edge for a point right at the scenario's own
// bbox boundary). Returns an opaque window object consumed by sampleElevation.
async function loadDemWindow(source, bboxLonLat, marginDeg = 0.5) {
  const tiff = isUrl(source) ? await GeoTIFF.fromUrl(source) : await GeoTIFF.fromFile(source);
  const image = await tiff.getImage();
  const [rMinX, rMinY, rMaxX, rMaxY] = image.getBoundingBox(); // degrees, WGS84
  const width = image.getWidth(), height = image.getHeight();
  const pxPerDegX = width / (rMaxX - rMinX);
  const pxPerDegY = height / (rMaxY - rMinY);

  const minLon = Math.max(rMinX, bboxLonLat.minLon - marginDeg);
  const maxLon = Math.min(rMaxX, bboxLonLat.maxLon + marginDeg);
  const minLat = Math.max(rMinY, bboxLonLat.minLat - marginDeg);
  const maxLat = Math.min(rMaxY, bboxLonLat.maxLat + marginDeg);

  const px0 = Math.max(0, Math.floor((minLon - rMinX) * pxPerDegX));
  const px1 = Math.min(width, Math.ceil((maxLon - rMinX) * pxPerDegX));
  const py0 = Math.max(0, Math.floor((rMaxY - maxLat) * pxPerDegY));
  const py1 = Math.min(height, Math.ceil((rMaxY - minLat) * pxPerDegY));

  const winWidth = px1 - px0, winHeight = py1 - py0;
  const rasters = await image.readRasters({ window: [px0, py0, px1, py1] });
  const raster = rasters[0];

  console.log(`DEM window loaded: ${winWidth}x${winHeight}px, ` +
    `${(raster.byteLength / 1024 / 1024).toFixed(1)}MB decoded, source=${isUrl(source) ? "url" : "file"}`);

  return {
    raster, winWidth, winHeight,
    // Geographic origin (top-left corner) and per-pixel step of the loaded window, used by
    // sampleElevation to convert a (lon, lat) into fractional pixel coordinates.
    originLon: rMinX + px0 / pxPerDegX,
    originLat: rMaxY - py0 / pxPerDegY,
    pxSizeLon: 1 / pxPerDegX,
    pxSizeLat: 1 / pxPerDegY,
  };
}

// Bilinear-samples elevation (meters) at (lon, lat) from a window loaded by loadDemWindow.
// Clamps to the window's edge rather than extrapolating/NaN-ing for a point right at the
// boundary (the marginDeg above keeps this from actually triggering in normal use).
function sampleElevation(demWindow, lon, lat) {
  const { raster, winWidth, winHeight, originLon, originLat, pxSizeLon, pxSizeLat } = demWindow;
  let fx = (lon - originLon) / pxSizeLon;
  let fy = (originLat - lat) / pxSizeLat;
  fx = Math.max(0, Math.min(winWidth - 1.001, fx));
  fy = Math.max(0, Math.min(winHeight - 1.001, fy));
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = x0 + 1, y1 = y0 + 1;
  const tx = fx - x0, ty = fy - y0;
  const at = (x, y) => raster[y * winWidth + x];
  const top = at(x0, y0) + (at(x1, y0) - at(x0, y0)) * tx;
  const bottom = at(x0, y1) + (at(x1, y1) - at(x0, y1)) * tx;
  return top + (bottom - top) * ty;
}

module.exports = { loadDemWindow, sampleElevation };
