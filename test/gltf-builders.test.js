"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { computeTileVertexNormals, buildBorderGltf } = require("../lib/gltf-builders");

function len3(v) { return Math.hypot(v[0], v[1], v[2]); }

// Reads the NORMAL accessor of a buildBorderGltf result back into a flat array of [x,y,z] triples.
function readNormals(result) {
  const gltf = result.gltf;
  const normAcc = gltf.accessors[gltf.meshes[0].primitives[0].attributes.NORMAL];
  const bv = gltf.bufferViews[normAcc.bufferView];
  const floats = new Float32Array(result.binBuf.buffer, result.binBuf.byteOffset + (bv.byteOffset || 0), normAcc.count * 3);
  const out = [];
  for (let i = 0; i < normAcc.count; i++) out.push([floats[i * 3], floats[i * 3 + 1], floats[i * 3 + 2]]);
  return out;
}

test("computeTileVertexNormals: a flat horizontal quad (2 triangles) gets straight-up normals", () => {
  const positions = [
    { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }, { x: 0, y: 0, z: 1 },
  ];
  const indices = [0, 1, 2, 0, 2, 3];
  const normals = computeTileVertexNormals(positions, indices);
  assert.equal(normals.length, 4);
  for (const n of normals) {
    assert.ok(Math.abs(len3(n) - 1) < 1e-9, "every normal must be unit length");
    assert.ok(n[1] > 0.99, `flat quad should have a straight-up normal, got ${n}`);
  }
});

test("computeTileVertexNormals: a sloped quad's normal tilts consistently with its true slope direction", () => {
  // A quad tilted so Y rises with Z (like a slope facing -Z).
  const positions = [
    { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 0, y: 1, z: 1 },
  ];
  const indices = [0, 1, 2, 0, 2, 3];
  const normals = computeTileVertexNormals(positions, indices);
  for (const n of normals) {
    assert.ok(n[1] > 0, "still forced to the upward hemisphere");
    assert.ok(Math.abs(n[2]) > 0.01, "a real slope along Z must show up as a non-zero Z component");
  }
});

test("computeTileVertexNormals: a degenerate (zero-area) triangle is excluded, tracked in stats", () => {
  const positions = [
    { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, // collinear -- zero area
  ];
  const indices = [0, 1, 2];
  const stats = { degenerateTriangles: 0, zeroNormalVertices: 0 };
  const normals = computeTileVertexNormals(positions, indices, stats);
  assert.equal(stats.degenerateTriangles, 1);
  // No contributing triangle at all -- every vertex falls back to flat-up, per the module's own
  // documented "isolated/all-degenerate -> flat-up rather than a zero vector" behavior.
  for (const n of normals) assert.deepEqual(n, [0, 1, 0]);
  assert.equal(stats.zeroNormalVertices, 3);
});

test("computeTileVertexNormals: a normal-facing-down triangle is forced to the upward hemisphere", () => {
  // Winding order that would naturally produce a downward-facing cross product.
  const positions = [
    { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 },
  ];
  const indices = [0, 1, 2];
  const normals = computeTileVertexNormals(positions, indices);
  for (const n of normals) assert.ok(n[1] >= 0, "this mesh is a single-valued height field -- normals must never point downward");
});

test("computeTileVertexNormals: a long thin sliver triangle is excluded from normal accumulation", () => {
  // A well-formed triangle sharing 2 vertices with an extremely long/thin sliver -- the sliver
  // must not drag the shared vertices' normals toward its own odd direction.
  const positions = [
    { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0.5, y: 0, z: 1 }, // well-formed, flat-up
    { x: 100, y: 5, z: 0.001 }, // far, sharply-elevated point forming a sliver with vertex 0,1
  ];
  const wellFormed = [0, 1, 2];
  const sliver = [0, 1, 3]; // aspect ratio between edge (0,1) [len 1] and edge to far point [len ~100] is extreme
  const stats = { degenerateTriangles: 0, zeroNormalVertices: 0, sliverTriangles: 0 };
  const normals = computeTileVertexNormals(positions, [...wellFormed, ...sliver], stats);
  assert.ok(stats.sliverTriangles >= 1, "the far/thin triangle should be classified as a sliver and excluded");
  // Vertex 0 and 1 are shared by both triangles -- since the sliver is excluded, their normal
  // should still read as the well-formed triangle's flat-up normal, not skewed by the sliver.
  assert.ok(normals[0][1] > 0.99, `vertex 0 normal should stay flat-up despite the excluded sliver, got ${normals[0]}`);
  assert.ok(normals[1][1] > 0.99, `vertex 1 normal should stay flat-up despite the excluded sliver, got ${normals[1]}`);
});

// Regression coverage for a real reported defect: buildBorderGltf used to hardcode every border
// quad's normal to straight up regardless of actual slope, so a border strip climbing a real DEM
// hillside shaded identically to a flat one -- no lighting gradient at all -- and visually read
// as "just a flat line" even though its vertices genuinely followed the terrain (confirmed live:
// real province/state border quads in a DEM build have a substantial per-quad Y range, not flat).
test("buildBorderGltf: a flat (no demSampler) border gets a straight-up normal", () => {
  const result = buildBorderGltf([{ ax: 0, az: 0, bx: 10, bz: 0 }], { borderY: 0.03, borderWidth: 0.25 });
  const normals = readNormals(result);
  for (const n of normals) {
    assert.ok(Math.abs(len3(n) - 1) < 1e-4, "normal must be unit length");
    assert.ok(n[1] > 0.99, `flat border should have a straight-up normal, got ${n}`);
  }
});

test("buildBorderGltf: a border climbing a real DEM slope gets a normal that tilts with it", () => {
  // y rises 1:1 with z -- a 45-degree slope running along the border's own direction.
  const demSampler = (x, z) => z;
  const result = buildBorderGltf([{ ax: 0, az: 0, bx: 0, bz: 10 }], { borderY: 0.03, borderWidth: 0.25, demSampler, demOffset: 0 });
  const normals = readNormals(result);
  for (const n of normals) {
    assert.ok(Math.abs(len3(n) - 1) < 1e-4, "normal must be unit length");
    assert.ok(n[1] > 0, "still forced to the upward hemisphere");
    assert.ok(Math.abs(n[2]) > 0.5, `a 45-degree slope must produce a strongly tilted normal, got ${n}`);
  }
});

test("buildBorderGltf: normal direction is independent of demOffset (a pure vertical shift)", () => {
  const demSampler = (x, z) => z * 2; // steeper slope
  const flat = buildBorderGltf([{ ax: 0, az: 0, bx: 0, bz: 10 }], { borderY: 0.03, borderWidth: 0.25, demSampler, demOffset: 0 });
  const shifted = buildBorderGltf([{ ax: 0, az: 0, bx: 0, bz: 10 }], { borderY: 0.03, borderWidth: 0.25, demSampler, demOffset: 5 });
  const n1 = readNormals(flat)[0], n2 = readNormals(shifted)[0];
  assert.ok(Math.abs(n1[0] - n2[0]) < 1e-6 && Math.abs(n1[1] - n2[1]) < 1e-6 && Math.abs(n1[2] - n2[2]) < 1e-6,
    `a constant vertical offset must not change the slope-derived normal: ${n1} vs ${n2}`);
});
