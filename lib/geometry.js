// lib/geometry.js — 2D polygon math shared across the tiling pipeline and any companion
// scripts/tooling. Pure functions, no config/state dependency.

"use strict";

function polygonArea2D(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  }
  return Math.abs(a) / 2;
}

// ---- Point-in-polygon (ray casting) ------------------------------------

function pointInPolygon(px, pz, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, zi = ring[i].z;
    const xj = ring[j].x, zj = ring[j].z;
    if (((zi > pz) !== (zj > pz)) && (px < (xj - xi) * (pz - zi) / (zj - zi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

function ringBbox(ring) {
  let minX=Infinity, maxX=-Infinity, minZ=Infinity, maxZ=-Infinity;
  for (const p of ring) {
    if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z; if (p.z > maxZ) maxZ = p.z;
  }
  return { minX, maxX, minZ, maxZ };
}

// Clip GeoJSON features to a lat/lon bounding box (drops parts whose full extent lies
// outside — a part is only excluded when it lies ENTIRELY outside the bbox, never based on
// centroid alone, so a polygon straddling the boundary is kept). Shared by the land feature
// list and the marine polygon dataset — same filter, two different inputs.
// droppedOut (optional): if passed, every part this drops for being entirely outside bbox gets
// pushed onto it as its own {type:"Feature", geometry, properties} -- lets a caller (the land
// call site, for the unmapped-land fill) recover what would otherwise vanish with no trace. A
// real country entirely outside the scenario's lon/lat box (Iceland, e.g. -24..-13 lon against
// this scenario's minLon:-12) is dropped HERE, before dissolveSmallRegions.excludeCountries ever
// runs -- so being listed in excludeCountries too is moot; it never survives to reach that
// filter. Confirmed live via a ground-plane color-swap diagnostic: Iceland rendered as bare
// ground (neither a tile nor the gray unmapped-land fill), because nothing captured it here.
function bboxClipFeatures(features, bbox, label, droppedOut) {
  if (!bbox) return features;
  let clippedParts = 0;
  const out = features.map(f => {
    const geom = f.geometry;
    if (!geom) return f;
    const filterRings = rings => {
      const outer = rings[0];
      let minLon=Infinity, maxLon=-Infinity, minLat=Infinity, maxLat_=-Infinity;
      for (const [lo, la] of outer) {
        if (lo < minLon) minLon = lo; if (lo > maxLon) maxLon = lo;
        if (la < minLat) minLat = la; if (la > maxLat_) maxLat_ = la;
      }
      if (bbox.minLon != null && maxLon < bbox.minLon) return false; // entirely west
      if (bbox.maxLon != null && minLon > bbox.maxLon) return false; // entirely east
      if (bbox.minLat != null && maxLat_ < bbox.minLat) return false; // entirely south
      if (bbox.maxLat != null && minLat > bbox.maxLat) return false;  // entirely north
      return true;
    };
    if (geom.type === "Polygon") {
      if (!filterRings(geom.coordinates)) {
        clippedParts++;
        if (droppedOut) droppedOut.push({ type: "Feature", geometry: geom, properties: f.properties });
        return null;
      }
    } else if (geom.type === "MultiPolygon") {
      const kept = [], dropped = [];
      for (const part of geom.coordinates) (filterRings(part) ? kept : dropped).push(part);
      clippedParts += dropped.length;
      if (droppedOut && dropped.length) {
        droppedOut.push({ type: "Feature", geometry: { type: "MultiPolygon", coordinates: dropped }, properties: f.properties });
      }
      if (kept.length === 0) return null;
      return { ...f, geometry: { ...geom, coordinates: kept } };
    }
    return f;
  }).filter(Boolean);
  if (clippedParts > 0) console.log(`bboxClip${label ? " (" + label + ")" : ""}: removed ${clippedParts} polygon parts outside bbox`);
  return out;
}

// ---- Polygon utilities for mesh generation -----------------------------

function centroid2D(pts) {
  let sx = 0, sz = 0;
  for (const p of pts) { sx += p.x; sz += p.z; }
  return { x: sx / pts.length, z: sz / pts.length };
}

function expandPolygon(pts, m) {
  // Offset each vertex along the average of the two adjacent edge outward normals
  // (Miter offset). This guarantees every edge moves outward by exactly m regardless
  // of vertex position relative to centroid, closing tile seams on elongated cells.
  const n = pts.length;
  return pts.map((p, i) => {
    const prev = pts[(i + n - 1) % n];
    const next = pts[(i + 1) % n];
    // Outward normals of the two edges sharing this vertex (CCW winding → right normal = outward)
    const e1x = p.x - prev.x, e1z = p.z - prev.z;
    const e2x = next.x - p.x, e2z = next.z - p.z;
    const l1 = Math.sqrt(e1x*e1x + e1z*e1z) || 1;
    const l2 = Math.sqrt(e2x*e2x + e2z*e2z) || 1;
    const n1x =  e1z/l1, n1z = -e1x/l1;  // right-hand normal of edge1
    const n2x =  e2z/l2, n2z = -e2x/l2;  // right-hand normal of edge2
    // Average miter direction
    let mx = n1x + n2x, mz = n1z + n2z;
    const ml = Math.sqrt(mx*mx + mz*mz) || 1;
    mx /= ml; mz /= ml;
    // Scale so the perpendicular distance to each edge is exactly m
    const dot = n1x*mx + n1z*mz;
    // Cap at 6× so very sharp corners still overlap neighbours without extreme spikes
    const scale = dot > 0.02 ? Math.min(m / dot, m * 6) : m * 6;
    return { x: p.x + mx*scale, z: p.z + mz*scale };
  });
}

// ---- Output-encoding helpers (data-size reduction) ----------------------
// Shrinking the generated data file here (before JSON.stringify) cuts both its on-disk
// size and the consumer's parse time without touching upstream geometry/tiling logic.

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

function roundPoint(p) {
  return { x: round4(p.x), z: round4(p.z) };
}

function perpendicularDistance(p, a, b) {
  const dx = b.x - a.x, dz = b.z - a.z;
  const len2 = dx * dx + dz * dz;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.z - a.z);
  let t = ((p.x - a.x) * dx + (p.z - a.z) * dz) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.z - (a.z + t * dz));
}

// Shortest distance from (x,z) to any segment in `segments` ([{a,b}, ...]). Used by the
// coastal DEM taper to measure how
// close a sampled point is to an actual sea-neighbor edge -- distance-based rather than
// exact-vertex-matched, since two genuinely adjacent tiles aren't guaranteed to share
// bit-exact boundary vertices (confirmed live: some do, some don't).
function distanceToNearestSegment(x, z, segments) {
  let best = Infinity;
  for (const { a, b } of segments) {
    const d = perpendicularDistance({ x, z }, a, b);
    if (d < best) best = d;
  }
  return best;
}

// Ramer-Douglas-Peucker on an open point chain (endpoints are always kept).
function rdpSimplify(points, eps) {
  if (points.length < 3) return points.slice();
  let maxDist = -1, splitIndex = -1;
  const a = points[0], b = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicularDistance(points[i], a, b);
    if (d > maxDist) { maxDist = d; splitIndex = i; }
  }
  if (maxDist > eps) {
    const left = rdpSimplify(points.slice(0, splitIndex + 1), eps);
    const right = rdpSimplify(points.slice(splitIndex), eps);
    return left.slice(0, -1).concat(right);
  }
  return [a, b];
}

// Simplify a closed ring (game polygon/hole boundary) by RDP-simplifying it as two
// open chains split at the midpoint, so both "ends" of the ring get a chance to be a
// kept RDP endpoint rather than the arbitrary start point silently surviving untouched.
function simplifyRing(ring, eps) {
  if (eps <= 0 || ring.length < 5) return ring;
  const closed = ring.length > 1 &&
    ring[0].x === ring[ring.length - 1].x && ring[0].z === ring[ring.length - 1].z;
  const body = closed ? ring.slice(0, -1) : ring.slice();
  if (body.length < 5) return ring;
  const mid = Math.floor(body.length / 2);
  const firstHalf = rdpSimplify(body.slice(0, mid + 1), eps);
  const secondHalf = rdpSimplify(body.slice(mid), eps);
  const merged = firstHalf.slice(0, -1).concat(secondHalf);
  return closed ? merged.concat([merged[0]]) : merged;
}

module.exports = {
  polygonArea2D,
  pointInPolygon,
  ringBbox,
  bboxClipFeatures,
  centroid2D,
  expandPolygon,
  round4,
  distanceToNearestSegment,
  roundPoint,
  perpendicularDistance,
  rdpSimplify,
  simplifyRing,
};
