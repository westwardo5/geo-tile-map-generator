// lib/state-clustering.js — Stage 0 Cause 2: recursive PCA/principal-axis bisection, splitting a
// country's real regions into K area-balanced clusters when the whole country is over-fragmented.
// The module uses only centroids and areas; callers union the member polygons in each cluster.
// It never reads or changes polygon geometry.
//
// Deterministic and closed-form (a 2x2 eigen-decomposition per split) -- no iteration, no
// randomness, unlike e.g. k-means. Area-weighted, not population-weighted: population weighting
// risks visually odd, highly elongated clusters in unevenly-populated countries, and
// area balance more directly targets the actual goal -- legible, gameplay-sized states).

"use strict";

// Splits `regions` (each { area, cx, cz, ... }) into two area-balanced groups along the
// direction of maximum spread (the principal eigenvector of the area-weighted covariance of
// their centroids). Returns [left, right] arrays of the original region objects.
function pcaBisectOnce(regions) {
  let totalArea = 0, mx = 0, mz = 0;
  for (const r of regions) { totalArea += r.area; mx += r.cx * r.area; mz += r.cz * r.area; }
  if (totalArea <= 0) totalArea = regions.length; // degenerate (zero-area inputs) -- fall back to unweighted
  mx /= totalArea; mz /= totalArea;

  let sxx = 0, szz = 0, sxz = 0;
  for (const r of regions) {
    const w = r.area > 0 ? r.area : 1;
    const dx = r.cx - mx, dz = r.cz - mz;
    sxx += w * dx * dx; szz += w * dz * dz; sxz += w * dx * dz;
  }
  sxx /= totalArea; szz /= totalArea; sxz /= totalArea;

  // Principal eigenvector of the symmetric 2x2 covariance matrix [[sxx,sxz],[sxz,szz]].
  // Larger eigenvalue: lambda1 = trace/2 + sqrt((trace/2)^2 - det). Eigenvector solves
  // (sxx - lambda1)*vx + sxz*vz = 0  =>  vx = sxz, vz = lambda1 - sxx.
  const trace = sxx + szz, det = sxx * szz - sxz * sxz;
  const disc = Math.sqrt(Math.max(0, (trace * trace) / 4 - det));
  const lambda1 = trace / 2 + disc;
  let vx = sxz, vz = lambda1 - sxx;
  let vlen = Math.hypot(vx, vz);
  if (vlen < 1e-9) { vx = 1; vz = 0; vlen = 1; } // isotropic distribution -- axis choice doesn't matter
  vx /= vlen; vz /= vlen;

  // Project each region's centroid onto the principal axis, sort, then split at the point that
  // best balances cumulative AREA (not count) on each side.
  const proj = regions.map(r => ({ r, t: (r.cx - mx) * vx + (r.cz - mz) * vz }));
  proj.sort((a, b) => a.t - b.t);
  let cum = 0, splitIdx = 1;
  for (let i = 0; i < proj.length; i++) {
    cum += proj[i].r.area;
    if (cum >= totalArea / 2) { splitIdx = i + 1; break; }
  }
  splitIdx = Math.max(1, Math.min(proj.length - 1, splitIdx));
  return [proj.slice(0, splitIdx).map(p => p.r), proj.slice(splitIdx).map(p => p.r)];
}

// Recursively bisects `regions` down to `k` clusters (halving k at each split, rounded).
// Stops early (returns fewer than k clusters) if a split ever produces an empty side or k<=1 --
// no infinite recursion, no forced degenerate single-region clusters beyond what the data allows.
function pcaSplitRecursive(regions, k) {
  if (k <= 1 || regions.length <= 1) return [regions];
  const leftK = Math.round(k / 2), rightK = k - leftK;
  const [left, right] = pcaBisectOnce(regions);
  if (!left.length || !right.length) return [regions]; // can't usefully split further
  return [...pcaSplitRecursive(left, leftK), ...pcaSplitRecursive(right, rightK)];
}

// Main entry point: cluster a country's regions into area-balanced groups sized around
// targetAreaUnits (world-units^2, same units as each region's own `area`). Returns an array of
// clusters, each an array of the original region objects (every input region appears in exactly
// one output cluster). If the country doesn't actually need splitting (k<=1), returns one
// cluster containing everything.
function pcaClusterCountry(regions, targetAreaUnits) {
  if (!regions.length) return [];
  const totalArea = regions.reduce((s, r) => s + r.area, 0);
  const k = Math.max(1, Math.round(totalArea / targetAreaUnits));
  if (k <= 1 || regions.length <= 1) return [regions];
  return pcaSplitRecursive(regions, k);
}

module.exports = { pcaClusterCountry, pcaBisectOnce, pcaSplitRecursive };
