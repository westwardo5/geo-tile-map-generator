// lib/gltf-builders.js — glTF mesh construction (merged per-country tiles, flat unmapped-land
// fill, merged border lines) and the shared asset-writing helper. Config-derived constants
// (colors, heights, widths) are passed in explicitly by the caller rather than read from a
// module-level global, so this module has no config/state dependency of its own.

"use strict";

const fs     = require("fs");
const path   = require("path");
const crypto = require("crypto");
const earcut = require("earcut").default;
const { expandPolygon, distanceToNearestSegment } = require("./geometry");
const { generateInteriorPoints, triangulateDensified } = require("./mesh-densify");

// ---- Merged tile glTF (all tiles, one primitive per country) -----------
// One file, one entity, one draw call per distinct country used (plus one for sea) -- was one
// per terrain type (max 9 now -- see build_geo_tiles.js's WG_TERRAIN_COLORS). Terrain type
// remains available as per-tile metadata; it no longer drives fill color, which represents the
// tile's country.
function groupKeyForTile(tile) {
  return tile.isSea ? "__sea__" : (tile.countryCode || "__unknown__");
}
function colorForTile(tile, waterColor, countryColors, fallbackCountryColor) {
  if (tile.isSea) return waterColor;
  return (tile.countryCode && countryColors[tile.countryCode]) || fallbackCountryColor;
}

// Real per-vertex normals from post-displacement triangle geometry (Stage 8, replacing the
// former hardcoded (0,1,0) -- flat normals meant directional lighting lit every triangle as if
// perfectly horizontal regardless of true DEM slope, which is both
// why elevation read as visually flat/uniform and a contributor to the "white streak"
// overbright artifact). Face normal per triangle (cross product of two edge vectors),
// accumulated and averaged per vertex.
//
// Forced to the "up" hemisphere (ny >= 0) rather than trusting triangle winding: poly2tri's
// output has a documented history of inconsistent winding on a small number of triangles per
// scenario (harmless before, since a flat single-material color never depended on normal
// direction -- see Stage 4b's "lone inverted-winding triangle" note), which would otherwise
// flip those triangles' lighting upside-down now that normals are load-bearing. This mesh is
// a single-valued height field (one Y per X,Z), so "the surface generally faces upward, never
// downward" is a safe, always-correct assumption here, not a hack specific to one bug.
//
// positions/indices are tile-local (never span multiple tiles -- each tile's own {allPts,
// tileIdx} is independent even after later concatenation into the shared per-group buffer),
// so this is called once per tile, before that concatenation happens.
// Sliver triangles (long/thin, not necessarily tiny-area) get excluded from normal
// accumulation entirely above this max/min-edge-length ratio -- see the header comment inside
// the loop below for why area-weighting alone (the first attempted fix) wasn't enough.
const SLIVER_ASPECT_RATIO_LIMIT = 12;

function computeTileVertexNormals(positions, indices, stats) {
  const n = positions.length;
  const acc = new Float64Array(n * 3);
  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t], ib = indices[t + 1], ic = indices[t + 2];
    const a = positions[ia], b = positions[ib], c = positions[ic];
    const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
    const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
    const wx = c.x - b.x, wy = c.y - b.y, wz = c.z - b.z;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-12) { if (stats) stats.degenerateTriangles++; continue; } // zero-area triangle
    // Sliver check: a LONG thin triangle (e.g. one spanning a real, sharp elevation jump over a
    // short horizontal run) can still have substantial area -- proportional to length x width,
    // not just width -- so area-weighting (below) alone doesn't suppress it: measured live
    // 2026-07-31, the "white streak" artifact persisted even after area-weighting AND after
    // de-exaggerating the slope fed into normals (see build_geo_tiles.js's demNormalExaggeration
    // comment), surviving even with bloom fully disabled and exposure at 1 -- ruling out both a
    // lighting/bloom-amplification explanation and a tiny-area-sliver explanation. What's left is
    // the triangle's SHAPE itself: a long/thin triangle's face normal can point in a wildly
    // different direction than its well-formed neighbors even when "correct" for that literal
    // triangle, and at these tile-edge/densification-grid boundaries such shapes are expected
    // (Stage 4's own header comment already documents this pipeline's history of
    // slivers/near-duplicate vertices). Excluding them from accumulation (not from the mesh --
    // the triangle still renders, it just doesn't donate its own odd normal to its vertices) lets
    // those vertices inherit a normal purely from their well-formed neighboring triangles instead.
    const e1 = Math.hypot(ux, uy, uz), e2 = Math.hypot(vx, vy, vz), e3 = Math.hypot(wx, wy, wz);
    const maxE = Math.max(e1, e2, e3), minE = Math.min(e1, e2, e3);
    if (minE > 1e-9 && maxE / minE > SLIVER_ASPECT_RATIO_LIMIT) {
      if (stats) stats.sliverTriangles = (stats.sliverTriangles || 0) + 1;
      continue;
    }
    if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; } // force upward hemisphere
    // Deliberately NOT normalized to unit length before accumulating -- this cross product's
    // magnitude is proportional to the triangle's area (2x area), so leaving it as-is gives a
    // real AREA-WEIGHTED vertex normal, suppressing small-area (but not necessarily sliver-
    // shaped) triangles' influence the same way the aspect-ratio check above suppresses
    // sliver-shaped (but not necessarily small-area) ones -- the two checks catch different
    // failure modes.
    acc[ia * 3] += nx; acc[ia * 3 + 1] += ny; acc[ia * 3 + 2] += nz;
    acc[ib * 3] += nx; acc[ib * 3 + 1] += ny; acc[ib * 3 + 2] += nz;
    acc[ic * 3] += nx; acc[ic * 3 + 1] += ny; acc[ic * 3 + 2] += nz;
  }
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const x = acc[i * 3], y = acc[i * 3 + 1], z = acc[i * 3 + 2];
    const len = Math.hypot(x, y, z);
    if (len < 1e-9) {
      // No valid contributing triangle (isolated/all-degenerate) -- fall back to flat-up
      // rather than propagate a zero vector, which would break the shader's normalize().
      if (stats) stats.zeroNormalVertices++;
      out[i] = [0, 1, 0];
    } else {
      out[i] = [x / len, y / len, z / len];
    }
  }
  return out;
}

// opts: { yFace, expandM, waterColor, countryColors, fallbackCountryColor, demSampler?,
//         interiorGridSpacingUnits? }
// demSampler (x, z) -> y: when present, land tiles (never sea -- water stays flat by design,
// get real elevation via a densified
// triangulation (interior Steiner points + poly2tri) instead of the plain earcut path, so
// relief appears WITHIN a tile's interior, not just at its boundary. poly2tri is a
// constrained triangulator, stricter about malformed input than earcut's ear-clipping (this
// pipeline's geometry has a real history of slivers/near-duplicate vertices/degenerate
// holes) -- any tile that fails densified triangulation falls back to the plain earcut path
// (real elevation only at its boundary, flat interior) rather than failing the whole build.
function buildMergedTilesGltf(allTiles, opts) {
  const { yFace, expandM, waterColor, countryColors, fallbackCountryColor, demSampler,
          interiorGridSpacingUnits, coastalTaperDistanceUnits,
          verticalExaggeration, normalExaggeration } = opts;
  // Stage 8: normals are computed from a SEPARATE, milder de-exaggeration of Y than the one
  // used for the actual vertex position -- see build_geo_tiles.js's demNormalExaggeration
  // comment for the measured 35%-of-vertices-near-vertical evidence this fixes. Only meaningful
  // when both are set (i.e. demElevation is active); 1 otherwise (a no-op scale).
  const normalYScale = (verticalExaggeration && normalExaggeration)
    ? normalExaggeration / verticalExaggeration
    : 1;

  // Group tiles by country (sea tiles form their own group, keeping the existing water color)
  const byGroup = {};
  for (const tile of allTiles) {
    const key = groupKeyForTile(tile);
    if (!byGroup[key]) byGroup[key] = [];
    byGroup[key].push(tile);
  }

  const primitives = [], materials = [], accessors = [], bufferViews = [];
  const binParts = [];
  let byteOffset = 0, accBase = 0, bvBase = 0;
  let densifiedCount = 0, fallbackCount = 0;
  const normalStats = { degenerateTriangles: 0, zeroNormalVertices: 0 };

  for (const groupKey of Object.keys(byGroup)) {
    const groupTiles = byGroup[groupKey];
    const color = colorForTile(groupTiles[0], waterColor, countryColors, fallbackCountryColor);
    const posVals = [], normVals = [], idxVals = [];
    let vtxBase = 0;

    for (const tile of groupTiles) {
      const outer = expandPolygon(tile._polygon, expandM);
      const holes = tile._holeRings || [];

      // A tile with real holes (a sea cell excluding an island, e.g.) needs earcut's hole-aware
      // form: one flat vertex array with the outer ring first, each hole ring appended after,
      // plus holeIndices marking where each hole starts. Hole rings are NOT run through
      // expandPolygon -- that outward miter push exists to close seams between adjacent
      // same-terrain tiles; a hole boundary is a real land/sea edge (computeAdjacency already
      // matches it exactly against the neighboring tile's own polygon), not a seam.
      let allPts, holeIdx, tileIdx;
      let densified = false;
      if (demSampler && !tile.isSea) {
        try {
          // Triangulate on the RAW (unexpanded) polygon -- expandPolygon's seam-closing
          // offset can produce a self-intersecting ring on complex real coastlines, which
          // poly2tri can't safely handle even when it doesn't throw, and even when it doesn't
          // throw the post-hoc boundary push can badly distort a triangle near a fixed
          // interior point (see triangulateDensified's header comment for both).
          //
          // Stage 8 correction (2026-07-31): maxShiftUnits defaulted to 0 (no push at all)
          // since last session, which does avoid that distortion, but it also means densified
          // land tiles never get expandPolygon's seam-closing push applied AT ALL -- every
          // OTHER tile type (earcut, non-DEM) triangulates directly on the already-expanded
          // `outer` ring, so its neighbors' seams close normally. Confirmed live: two visually
          // adjacent Spain tiles' polygons matched in shape but had a real, visible gap between
          // them where neither tile's rendered mesh reached -- exactly what disabling the push
          // for this one tile-triangulation path would produce.
          //
          // IMPORTANT correction, same session: this was NOT the cause of the widely-reported
          // "white streak" artifact. A direct A/B rebuild (same scene, same new directional
          // light below, only this value changed: 0 vs expandM*6) produced pixel-identical
          // captures -- the streak artifact's real cause was the scene lighting setup (see the
          // directional light added below), not this seam gap. This fix is kept anyway because
          // it's independently real and correct (restores the same seam-closing every other
          // tile type already gets, matching the Lofoten-class "real but subtle, made visible by
          // DEM depth cues" gap pattern) -- just not the dominant defect it first looked like.
          const interior = generateInteriorPoints(tile._polygon, holes, interiorGridSpacingUnits);
          const result = triangulateDensified(tile._polygon, outer, holes, interior, expandM * 6);
          allPts = result.allPts;
          tileIdx = result.tileIdx;
          densified = true;
          densifiedCount++;
        } catch (e) {
          fallbackCount++;
          // fall through to the plain earcut path below
        }
      }
      if (!densified) {
        if (holes.length) {
          allPts = outer.slice();
          holeIdx = [];
          for (const hole of holes) { holeIdx.push(allPts.length); allPts.push(...hole); }
        } else {
          allPts = outer;
          holeIdx = undefined;
        }
        const flat = allPts.flatMap(p => [p.x, p.z]);
        tileIdx = earcut(flat, holeIdx);
      }
      if (!tileIdx || tileIdx.length === 0) continue;

      const tilePositions = new Array(allPts.length);
      const tileNormalPositions = new Array(allPts.length);
      for (let vi = 0; vi < allPts.length; vi++) {
        const p = allPts[vi];
        let y = yFace;
        if (demSampler && !tile.isSea) {
          y = demSampler(p.x, p.z);
          // Coastal taper (Stage 4b): confirmed live that without this, land elevation can
          // reach 1000m+ right next to a sea tile forced flat at yFace -- a real, dramatic
          // cliff. Ease toward yFace as a point approaches a sea-neighbor edge, full
          // elevation only past coastalTaperDistanceUnits.
          if (tile._seaNeighborSegments) {
            const dist = distanceToNearestSegment(p.x, p.z, tile._seaNeighborSegments);
            const t = Math.max(0, Math.min(1, dist / coastalTaperDistanceUnits));
            y = yFace + (y - yFace) * t;
          }
        }
        tilePositions[vi] = { x: p.x, y, z: p.z };
        // Milder de-exaggerated Y for normal computation only -- see normalYScale above. The
        // rendered position keeps full verticalExaggeration; only the slope fed to lighting is
        // toned down.
        tileNormalPositions[vi] = { x: p.x, y: yFace + (y - yFace) * normalYScale, z: p.z };
      }
      // Real normals (Stage 8) from the tile's own final triangle geometry -- must run after
      // every vertex's Y is resolved above, and before positions/normals are pushed into the
      // shared per-group buffers below.
      const tileNormals = computeTileVertexNormals(tileNormalPositions, tileIdx, normalStats);
      for (let vi = 0; vi < tilePositions.length; vi++) {
        const tp = tilePositions[vi];
        posVals.push(tp.x, tp.y, tp.z);
        const nrm = tileNormals[vi];
        normVals.push(nrm[0], nrm[1], nrm[2]);
      }
      for (const i of tileIdx) idxVals.push(vtxBase + i);
      vtxBase += allPts.length;
    }
    if (idxVals.length === 0) continue;

    const posFloats = new Float32Array(posVals);
    const normFloats = new Float32Array(normVals);
    // Vertex count can exceed 65,535 for large terrain groups (e.g. a continent-wide "plains"
    // primitive) — a Uint16Array index silently wraps modulo 65536 past that, corrupting
    // triangles into referencing unrelated, distant vertices (the "spike" mesh artifact).
    const needsU32  = vtxBase > 65535;
    const idxTyped  = needsU32 ? new Uint32Array(idxVals) : new Uint16Array(idxVals);
    const idxComponentType = needsU32 ? 5125 /* UNSIGNED_INT */ : 5123 /* UNSIGNED_SHORT */;
    const posBuf    = Buffer.from(posFloats.buffer);
    const normBuf   = Buffer.from(normFloats.buffer);
    let   idxBuf    = Buffer.from(idxTyped.buffer);
    const pad = (4 - (idxBuf.length % 4)) % 4;
    if (pad) idxBuf = Buffer.concat([idxBuf, Buffer.alloc(pad)]);

    bufferViews.push(
      {buffer:0, byteOffset,                  byteLength:posBuf.length,  target:34962},
      {buffer:0, byteOffset:byteOffset+posBuf.length,  byteLength:normBuf.length, target:34962},
      {buffer:0, byteOffset:byteOffset+posBuf.length+normBuf.length, byteLength:idxBuf.length, target:34963},
    );
    byteOffset += posBuf.length + normBuf.length + idxBuf.length;
    binParts.push(posBuf, normBuf, idxBuf);

    // Y bounds used to track a hardcoded [yFace, yFace] since every vertex sat at the same
    // flat height -- no longer true once demSampler gives each vertex real elevation, so
    // track real min/max Y here too (a wrong accessor bound can corrupt glTF-consumer-side
    // bounding-volume/frustum-culling logic even though the actual vertex data is correct).
    let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity,minZ=Infinity,maxZ=-Infinity;
    for (let i=0;i<posVals.length;i+=3){
      if(posVals[i]<minX)minX=posVals[i]; if(posVals[i]>maxX)maxX=posVals[i];
      if(posVals[i+1]<minY)minY=posVals[i+1]; if(posVals[i+1]>maxY)maxY=posVals[i+1];
      if(posVals[i+2]<minZ)minZ=posVals[i+2]; if(posVals[i+2]>maxZ)maxZ=posVals[i+2];
    }
    const vtxCount = posVals.length / 3;
    accessors.push(
      {name:"pos_"+groupKey,  bufferView:bvBase,   componentType:5126, count:vtxCount,      type:"VEC3",   min:[minX,minY,minZ], max:[maxX,maxY,maxZ]},
      {name:"norm_"+groupKey, bufferView:bvBase+1, componentType:5126, count:vtxCount,      type:"VEC3"},
      {name:"idx_"+groupKey,  bufferView:bvBase+2, componentType:idxComponentType, count:idxVals.length,type:"SCALAR"},
    );
    const matIdx = materials.length;
    const [r,g,b] = color;
    materials.push({
      name:"mat_"+groupKey,
      pbrMetallicRoughness:{baseColorFactor:[r,g,b,1],metallicFactor:0,roughnessFactor:0.9},
      // Stage 8: was emissiveFactor:[r,g,b] (full 1.0x, same as baseColor) -- confirmed (via
      // the border mesh's own prior "renders white instead of baked grey" bug and its fix,
      // same pattern) that any nonzero emissive stacks ADDITIVELY on top of ordinary PBR lit
      // shading, independent of exposure. Combined with real per-vertex normals (this same
      // stage) actually letting the sun light triangles per their true slope, a full-emissive
      // floor pushed brightly-lit triangles past 1.0 before tonemapping/bloom -- the direct
      // cause of the "white streak" artifact. Zeroed for DEM scenarios to match the border
      // mesh's own already-proven fix (production's environment HDRI change gives those a
      // nonzero ambient/IBL floor instead).
      //
      // Flat, non-DEM scenarios use KHR_materials_unlit so their base colors remain consistent
      // regardless of scene lighting. DEM scenarios retain lit materials for terrain shading.
      emissiveFactor: [0, 0, 0], doubleSided:true,
      ...(demSampler ? {} : { extensions: { KHR_materials_unlit: {} } }),
    });
    primitives.push({attributes:{POSITION:accBase, NORMAL:accBase+1}, indices:accBase+2, material:matIdx});
    accBase += 3;
    bvBase  += 3;
    console.log(`  country '${groupKey}': ${groupTiles.length} tiles, ${vtxCount} verts, ${idxVals.length} indices`);
  }

  if (demSampler) {
    console.log(`  DEM densified triangulation: ${densifiedCount} tiles densified, ` +
      `${fallbackCount} fell back to plain earcut (real elevation only at boundary for those)`);
  }
  console.log(`  Vertex normals: ${normalStats.degenerateTriangles} degenerate triangles skipped, ` +
    `${normalStats.zeroNormalVertices} vertices fell back to flat-up (0,1,0)`);

  const binBuf = Buffer.concat(binParts);
  const gltf = {
    asset: {version:"2.0", generator:"build_geo_tiles.js (merged tiles)"},
    scene:0, scenes:[{nodes:[0]}], nodes:[{name:"wg_tiles", mesh:0}],
    meshes:[{name:"wg_tiles_mesh", primitives}],
    materials, accessors, bufferViews,
    buffers:[{byteLength:binBuf.length, uri:"wg_tiles.bin"}],
    // KHR_materials_unlit is only actually referenced by a material when demSampler is absent
    // (see materials.push above) -- declared here whenever ANY flat/non-DEM group exists in
    // this mesh (demSampler itself is scenario-wide, so either all groups use it or none do).
    ...(demSampler ? {} : { extensionsUsed: ["KHR_materials_unlit"] }),
  };
  return {gltf, binBuf};
}

// ---- Flat single-color fill mesh (unmapped/excluded land) --------------
// Much simpler sibling of buildMergedTilesGltf: one material, one primitive, no per-terrain
// grouping and no expandPolygon seam-closing (these parts don't need to butt seamlessly against
// gameplay tile neighbors -- they're a static backdrop). Rendered slightly above tile fill
// (yHeight between Y_FACE and BORDER_Y) so it draws over whatever water tiles already occupy
// this footprint -- named-sea derivation only ever subtracts SURVIVING land, so a sea polygon
// can silently extend across land the pipeline chose not to tile (see the excludedLandFeatures
// comment above).
function buildFlatFillGltf(parts, color, yHeight, useEmissive = false) {
  const posVals = [], normVals = [], idxVals = [];
  let vtxBase = 0;

  for (const part of parts) {
    const outer = part.outerRing;
    const holes = part.holeRings || [];
    if (!outer || outer.length < 3) continue;

    let allPts, holeIdx;
    if (holes.length) {
      allPts = outer.slice();
      holeIdx = [];
      for (const hole of holes) { holeIdx.push(allPts.length); allPts.push(...hole); }
    } else {
      allPts = outer;
      holeIdx = undefined;
    }
    const flat = allPts.flatMap(p => [p.x, p.z]);
    const partIdx = earcut(flat, holeIdx);
    if (!partIdx || partIdx.length === 0) continue;

    for (const p of allPts) { posVals.push(p.x, yHeight, p.z); normVals.push(0, 1, 0); }
    for (const i of partIdx) idxVals.push(vtxBase + i);
    vtxBase += allPts.length;
  }
  if (idxVals.length === 0) return null;

  const posFloats = new Float32Array(posVals);
  const normFloats = new Float32Array(normVals);
  const needsU32 = vtxBase > 65535;
  const idxTyped = needsU32 ? new Uint32Array(idxVals) : new Uint16Array(idxVals);
  const idxComponentType = needsU32 ? 5125 /* UNSIGNED_INT */ : 5123 /* UNSIGNED_SHORT */;
  const posBuf  = Buffer.from(posFloats.buffer);
  const normBuf = Buffer.from(normFloats.buffer);
  let   idxBuf  = Buffer.from(idxTyped.buffer);
  const pad = (4 - (idxBuf.length % 4)) % 4;
  if (pad) idxBuf = Buffer.concat([idxBuf, Buffer.alloc(pad)]);
  const binBuf = Buffer.concat([posBuf, normBuf, idxBuf]);

  let minX=Infinity,maxX=-Infinity,minZ=Infinity,maxZ=-Infinity;
  for (let i=0;i<posVals.length;i+=3){
    if(posVals[i]<minX)minX=posVals[i]; if(posVals[i]>maxX)maxX=posVals[i];
    if(posVals[i+2]<minZ)minZ=posVals[i+2]; if(posVals[i+2]>maxZ)maxZ=posVals[i+2];
  }
  const vtxCount = posVals.length / 3;
  const [r,g,b] = color;

  const gltf = {
    asset: {version:"2.0", generator:"build_geo_tiles.js (unmapped land)"},
    scene:0, scenes:[{nodes:[0]}], nodes:[{name:"wg_unmapped_land", mesh:0}],
    meshes:[{name:"wg_unmapped_land_mesh", primitives:[{
      attributes:{POSITION:0,NORMAL:1}, indices:2, material:0
    }]}],
    materials:[{
      name:"unmapped_land_material",
      pbrMetallicRoughness:{baseColorFactor:[r,g,b,1],metallicFactor:0,roughnessFactor:0.9},
      // Stage 8: zeroed to match the tile-fill and border-mesh materials -- same
      // full-emissive-stacks-additively risk, even though this mesh stays flat (no DEM).
      // Unmapped land is always flat, regardless of the scenario's DEM setting, so the caller
      // passes useEmissive explicitly. Unlit materials preserve base colors under any lighting.
      emissiveFactor: [0, 0, 0], doubleSided:true,
      ...(useEmissive ? { extensions: { KHR_materials_unlit: {} } } : {}),
    }],
    accessors: [
      {name:"position",bufferView:0,componentType:5126,count:vtxCount,type:"VEC3",min:[minX,yHeight,minZ],max:[maxX,yHeight,maxZ]},
      {name:"normal",  bufferView:1,componentType:5126,count:vtxCount,type:"VEC3"},
      {name:"indices", bufferView:2,componentType:idxComponentType, count:idxVals.length,type:"SCALAR"},
    ],
    bufferViews: [
      {buffer:0, byteOffset:0, byteLength:posBuf.length, target:34962},
      {buffer:0, byteOffset:posBuf.length, byteLength:normBuf.length, target:34962},
      {buffer:0, byteOffset:posBuf.length+normBuf.length, byteLength:idxBuf.length, target:34963},
    ],
    buffers:[{byteLength:binBuf.length, uri:"wg_unmapped.bin"}],
    ...(useEmissive ? { extensionsUsed: ["KHR_materials_unlit"] } : {}),
  };
  return {gltf, binBuf};
}

// ---- Border mesh (merged, one per map) ---------------------------------

// opts: { maxBorderEdgeLengthUnits, borderY, borderWidth, color, binName, demSampler?, demOffset? }
// demSampler (x, z) -> y: when present (DEM-elevated scenarios), each vertex samples the same
// terrain-height closure build_geo_tiles.js already builds for tile meshes, offset by demOffset
// (= borderY - Y_FACE, the small existing lift that keeps a border drawing over the tile fill
// without z-fighting) instead of using the flat borderY constant for every vertex. A border edge
// crossing a slope then tilts to match the terrain instead of floating above a valley or getting
// buried under a peak. Omitting demSampler reproduces the exact prior flat-borderY behavior.
function buildBorderGltf(borderEdges, opts) {
  const { borderY, borderWidth, demSampler } = opts;
  const demOffset = opts.demOffset || 0;
  const [cr, cg, cb] = opts.color || [0, 0, 0]; // default: today's solid black state/country border
  // Must match whatever filename the caller's writeAsset() call actually writes the .bin as (see
  // build_geo_tiles.js's call sites) -- this is the gltf's own buffers[0].uri, resolved relative
  // to the gltf's own directory by the engine's loader. Previously hardcoded to "wg_borders.bin",
  // which only accidentally matched the one (state-border) call site that used that exact name --
  // a second caller (province borders) using a different binName got a gltf pointing at a buffer
  // file that didn't exist in its own directory, so the mesh loaded with no real geometry at all
  // (entity spawned, visible:true, no error, just nothing to draw) -- confirmed live.
  const binName = opts.binName || "wg_borders.bin";
  const MAX_BORDER_LEN = opts.maxBorderEdgeLengthUnits ?? Infinity;
  // borderEdges: [{ax,az, bx,bz}, ...] each is a line segment to extrude into a strip
  const posArr = [], indices = [];

  // Each quad used to be extended by a FIXED BORDER_W*0.5 beyond both endpoints to close
  // triple-junction gaps -- for an edge shorter than that extension, the quad became mostly
  // extension, not edge: a real coastline/admin-boundary's fine natural detail can include
  // edges under 0.02 units (confirmed live: Sicily's polygon has edges as short as 0.0156 units
  // against a borderWidth of 0.5, i.e. a fixed extension 30x+ longer than the edge itself),
  // and the resulting wildly-over-extended quads at clustered short edges rendered as a chaotic
  // "starburst" of spikes fanning out in each tiny edge's own direction. The previous fix
  // (skip any edge below a length floor) was too blunt: measured against the current build,
  // real admin-boundary polylines are so fine-grained that 76.8% of ALL matched cross-region
  // border edges fell under that floor, dropping most of the border mesh outright (visible as
  // pervasive dashing, not just at coastlines -- confirmed at ordinary land-land borders too,
  // e.g. France/France and Germany/Germany region boundaries). Fixed instead by capping the
  // extension itself to at most half the edge's own length, so short edges still render (no
  // more dropped/dashed segments) without the extension ever ballooning past the edge -- see
  // `ext` below.
  const normArr = [];
  let cappedExtension = 0;
  let skippedLong = 0;
  for (const { ax, az, bx, bz } of borderEdges) {
    const dx = bx - ax, dz = bz - az;
    const len = Math.sqrt(dx*dx + dz*dz);
    if (len < 1e-6) continue; // true degenerate (zero-length) edge, not a short-but-real one
    if (len > MAX_BORDER_LEN) { skippedLong++; continue; }
    const ux = dx / len, uz = dz / len;       // unit along edge
    const px = -uz * borderWidth * 0.5;          // perpendicular half-width
    const pz =  ux * borderWidth * 0.5;

    // Extend each quad by half-width beyond both endpoints so adjacent quads overlap at
    // triple-junction points, eliminating triangular gaps between them -- but never by more
    // than half the edge's own length, so a very short edge can't fan out into a starburst.
    const ext = Math.min(borderWidth * 0.5, len * 0.5);
    if (ext < borderWidth * 0.5) cappedExtension++;
    const ax2 = ax - ux * ext, az2 = az - uz * ext;
    const bx2 = bx + ux * ext, bz2 = bz + uz * ext;

    const ay = demSampler ? demSampler(ax2, az2) + demOffset : borderY;
    const by = demSampler ? demSampler(bx2, bz2) + demOffset : borderY;

    const v0 = { x: ax2 - px, y: ay, z: az2 - pz };
    const v1 = { x: ax2 + px, y: ay, z: az2 + pz };
    const v2 = { x: bx2 + px, y: by, z: bz2 + pz };
    const v3 = { x: bx2 - px, y: by, z: bz2 - pz };

    // Real per-quad face normal from the actual (DEM-sampled) corner positions, instead of a
    // hardcoded straight-up vector -- a border strip climbing a real slope previously shaded
    // identically to a flat one (no lighting gradient at all), which read as "just a flat
    // line" even though its vertices genuinely followed the terrain (confirmed live: quads
    // measured with a real per-quad Y range averaging 0.14-0.72 units, not flat). One flat-
    // shaded normal per quad is enough here -- unlike the tile mesh, a border quad is a
    // single simple plane, not a densified multi-triangle surface needing smooth blending.
    const e1x = v1.x - v0.x, e1y = v1.y - v0.y, e1z = v1.z - v0.z;
    const e2x = v3.x - v0.x, e2y = v3.y - v0.y, e2z = v3.z - v0.z;
    let nx = e1y*e2z - e1z*e2y;
    let ny = e1z*e2x - e1x*e2z;
    let nz = e1x*e2y - e1y*e2x;
    const nlen = Math.hypot(nx, ny, nz);
    if (nlen < 1e-12) { nx = 0; ny = 1; nz = 0; } // degenerate quad -- fall back to flat-up
    else { nx /= nlen; ny /= nlen; nz /= nlen; }
    if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; } // force upward hemisphere, matches tile-mesh convention

    const base = posArr.length / 3;
    posArr.push(v0.x, v0.y, v0.z,  v1.x, v1.y, v1.z,  v2.x, v2.y, v2.z,  v3.x, v3.y, v3.z);
    for (let k = 0; k < 4; k++) normArr.push(nx, ny, nz);
    indices.push(base, base+1, base+2,  base, base+2, base+3);
  }

  if (skippedLong > 0) console.log(`  maxBorderEdgeLengthUnits: skipped ${skippedLong} long cross-sea edges`);
  if (cappedExtension > 0) console.log(`  edges with capped extension (len < borderWidth): ${cappedExtension} (starburst guard, no longer dropped)`);
  if (indices.length === 0) return null;

  const posFloats = new Float32Array(posArr);
  const normFloats = new Float32Array(normArr);
  const vtxCount = posArr.length / 3;

  // vtxCount (4 per border edge) routinely exceeds 65,535 for dense border networks —
  // a Uint16Array index silently wraps modulo 65536 past that, corrupting quads into
  // referencing unrelated, distant vertices (the "spike" mesh artifact).
  const needsU32 = vtxCount > 65535;
  const idxTyped = needsU32 ? new Uint32Array(indices) : new Uint16Array(indices);
  const idxComponentType = needsU32 ? 5125 /* UNSIGNED_INT */ : 5123 /* UNSIGNED_SHORT */;
  const posBuf  = Buffer.from(posFloats.buffer);
  const normBuf = Buffer.from(normFloats.buffer);
  let idxBuf    = Buffer.from(idxTyped.buffer);
  const pad = (4 - (idxBuf.length % 4)) % 4;
  if (pad) idxBuf = Buffer.concat([idxBuf, Buffer.alloc(pad)]);
  const binBuf = Buffer.concat([posBuf, normBuf, idxBuf]);

  // Y bounds tracked for real (not just min:[minX,borderY,minZ]) now that DEM-elevated borders
  // vary per vertex -- a stale flat-Y accessor bound is invalid glTF (bounds must match the real
  // data) and risks incorrect frustum culling once the true elevation range exceeds it.
  let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity,minZ=Infinity,maxZ=-Infinity;
  for (let i = 0; i < posArr.length; i += 3) {
    if (posArr[i]   < minX) minX = posArr[i];
    if (posArr[i]   > maxX) maxX = posArr[i];
    if (posArr[i+1] < minY) minY = posArr[i+1];
    if (posArr[i+1] > maxY) maxY = posArr[i+1];
    if (posArr[i+2] < minZ) minZ = posArr[i+2];
    if (posArr[i+2] > maxZ) maxZ = posArr[i+2];
  }

  const gltf = {
    asset: { version: "2.0", generator: "build_geo_tiles.js (borders)" },
    scene: 0, scenes: [{nodes:[0]}],
    nodes: [{name:"wg_borders", mesh:0}],
    meshes: [{name:"wg_borders_mesh", primitives:[{
      attributes:{POSITION:0,NORMAL:1}, indices:2, material:0
    }]}],
    materials: [{
      name:"border_material",
      pbrMetallicRoughness:{baseColorFactor:[cr,cg,cb,1],metallicFactor:0,roughnessFactor:0.9},
      // 2026-07-28: emissive fully OFF, not a reduced fraction. A prior 0.25-scaled emissive
      // (kept "for the visible regardless of local lighting/shadow" property black effectively
      // got for free) still rendered province borders near-white live even at a moderate
      // baseColorFactor (confirmed against the 2026-07-27 grey default) -- any nonzero emissive
      // stacks additively on top of ordinary lit shading, and that stacking is what overexposes,
      // not the base color value itself (a flat reference primitive at the same baseColorFactor
      // with emissive=0.25x did NOT reproduce the blowout the real border mesh showed, isolating
      // emissive as the actual variable). baseColorFactor alone (lit normally, roughness 0.9,
      // metallic 0) already renders correctly -- borders just no longer stay lit through deep
      // shadow, an acceptable tradeoff over rendering white regardless of color.
      //
      // Borders remain lit and use zero emissive to avoid washing out under scene lighting,
      // regardless of whether the scenario uses DEM elevation.
      emissiveFactor: [0, 0, 0],
      doubleSided:true,
    }],
    accessors: [
      {name:"position",bufferView:0,componentType:5126,count:vtxCount,type:"VEC3",
       min:[minX,minY,minZ],max:[maxX,maxY,maxZ]},
      {name:"normal",  bufferView:1,componentType:5126,count:vtxCount,type:"VEC3"},
      {name:"indices", bufferView:2,componentType:idxComponentType,count:indices.length,type:"SCALAR"},
    ],
    bufferViews:[
      {buffer:0,byteOffset:0,                            byteLength:posBuf.length,  target:34962},
      {buffer:0,byteOffset:posBuf.length,                byteLength:normBuf.length, target:34962},
      {buffer:0,byteOffset:posBuf.length+normBuf.length, byteLength:idxBuf.length,  target:34963},
    ],
    buffers:[{byteLength:binBuf.length, uri:binName}],
  };
  return { gltf, binBuf };
}

// ---- Asset writing helpers ---------------------------------------------

function writeAsset(dir, id, gltf, binBuf, binName) {
  fs.mkdirSync(dir, { recursive: true });
  const gltfStr = JSON.stringify(gltf, null, 2);
  const gltfBuf = Buffer.from(gltfStr, "utf8");
  const sha256  = crypto.createHash("sha256").update(gltfBuf).digest("hex");
  const resolvedBin = binName || "wg_borders.bin";
  fs.writeFileSync(path.join(dir, resolvedBin), binBuf);
  const gltfName = id ? "tile_" + id + ".gltf" : resolvedBin.replace(/\.bin$/, ".gltf");
  const assetName = id ? "wg_tile_" + id : path.basename(dir);
  fs.writeFileSync(path.join(dir, gltfName), gltfStr);
  fs.writeFileSync(path.join(dir, "asset.json"), JSON.stringify({
    provider: "local",
    providerId: dir.replace(/\\/g, "/"),
    name: assetName,
    type: "model",
    license: "CC0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    author: "local user",
    sourceUrl: "file:///" + dir.replace(/\\/g, "/"),
    downloadedAt: new Date().toISOString(),
    files: [binName || "wg_borders.bin", gltfName],
    entryFile: gltfName,
    sha256,
    bytes: gltfBuf.length,
  }, null, 2));
  return { gltfName, sha256, bytes: gltfBuf.length };
}

module.exports = {
  groupKeyForTile,
  colorForTile,
  computeTileVertexNormals,
  buildMergedTilesGltf,
  buildFlatFillGltf,
  buildBorderGltf,
  writeAsset,
};
