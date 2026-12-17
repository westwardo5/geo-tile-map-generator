// lib/region-union.js — geometrically unions a region's own (possibly concatenated-but-touching)
// polygon parts into their real contiguous shape.
//
// dissolveSmallRegions (build_geo_tiles.js) merges several source admin-1 features into one
// logical region by CONCATENATING their polygons into a MultiPolygon, never geometrically
// unioning them -- so two parts sharing a region id can be genuinely touching (e.g. two of
// Greater London's boroughs), with the shared internal edge still present in each part's own
// outline. Left unfixed, the tiling loop in build_geo_tiles.js treated every one of these as its
// own independently-tiled "part", producing many arbitrary administrative-sliver tiles per
// region instead of real, deliberately-sized HOI4-style provinces.
//
// This bulk-unions each region's own parts in ONE polyClip.union call per region (same "one
// bulk multi-arg call" pattern lib/sea-regions.js's clipOpAllParts/deriveSeaRegionParts already
// use -- looping per-polygon previously measured minutes + 600MB+ RSS before being killed).
// Touching-but-separately-listed source polygons collapse into one real contiguous shape;
// genuinely disjoint islands/exclaves correctly remain separate real parts. Falls back to the
// original ungrouped parts for a region if the union throws or returns empty, rather than
// silently dropping real land.
//
// Originally this union only ever ran inside lib/adjacency.js's buildRegionOutlineBorderEdges,
// for border-line derivation only -- never for the tiles themselves. It's extracted here so
// build_geo_tiles.js's tiling loop can call the exact same logic before tiling, fixing the bug
// at its root instead of only papering over it visually.

"use strict";

const polyClip = require("polygon-clipping");
const { toClipRing } = require("./voronoi");
const { ringBbox } = require("./geometry");

// parts: array of { id, outerRing, holeRings, ... } (any extra fields, e.g. name/countryCode/
// props/isSea, are preserved on every output part via a shallow copy of the group's first part).
// Returns a new array, one or more entries per input id (fewer than the input in the common
// case; only genuinely disjoint real shapes produce more than one entry for a given id).
function unionRegionParts(parts) {
  const byId = new Map();
  for (const part of parts) {
    if (!byId.has(part.id)) byId.set(part.id, []);
    byId.get(part.id).push(part);
  }

  const result = [];
  for (const group of byId.values()) {
    if (group.length === 1) {
      result.push({ ...group[0], partIdx: 0 });
      continue;
    }

    let unioned;
    try {
      unioned = polyClip.union(...group.map(p => [toClipRing(p.outerRing), ...(p.holeRings || []).map(toClipRing)]));
    } catch (e) { unioned = null; }

    if (!unioned || !unioned.length) {
      group.forEach((p, i) => result.push({ ...p, partIdx: i }));
      continue;
    }

    const base = group[0];
    let partIdx = 0;
    for (const poly of unioned) {
      if (!poly.length || poly[0].length < 4) continue;
      const outerRing = poly[0].slice(0, -1).map(([x, z]) => ({ x, z }));
      const holeRings = poly.slice(1).filter(r => r.length >= 4).map(r => r.slice(0, -1).map(([x, z]) => ({ x, z })));
      result.push({ ...base, outerRing, holeRings, bb: ringBbox(outerRing), partIdx });
      partIdx++;
    }
    if (partIdx === 0) {
      // Union produced only degenerate rings -- fall back rather than silently dropping the region.
      group.forEach((p, i) => result.push({ ...p, partIdx: i }));
    }
  }
  return result;
}

module.exports = { unionRegionParts };
