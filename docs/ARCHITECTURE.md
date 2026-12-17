# Architecture

`build_geo_tiles.js` is the CLI entry point and orchestrator: config loading/validation and the
step-by-step pipeline in `main()` live there. Reusable geometry/projection/mesh-building logic
lives in `lib/`, kept separate so any companion tooling needing the same primitives (point-in-
polygon, projection, Voronoi math, etc.) can reuse them without pulling in the whole pipeline.

## Pipeline stages

`main()` runs these in order (numbered comments in `build_geo_tiles.js` match this list):

**0. Probe** — confirm the configured assets directory is writable before fetching anything.

**1. Fetch GeoJSON** — `config.geoJsonUrl` or `config.geoJsonFile`, the raw admin boundary
dataset (typically Natural Earth's `ne_10m_admin_1_states_provinces.geojson`). Clipped to
`config.bboxClip` if set (`lib/geometry.js`'s `bboxClipFeatures` — keeps a feature if ANY part
overlaps the box, never trims a kept feature's true shape).

**Region dissolve** — small admin-1 divisions get grouped into real regions/states via
`config.dissolveSmallRegions` (grouped by a real field like Natural Earth's `region`, or left
standalone). Two follow-up correction passes run after the initial grouping:
- **Orphan reassignment** (`lib/adjacency.js`'s `computeRegionAdjacencyWeights`) — a
  `byRegion`-tier country's feature with no real grouping value gets attached to whichever real
  same-country sibling it shares the *longest* actual border with, not left as its own tiny
  1-tile region.
- **Country-level geometric clustering** (`lib/state-clustering.js`'s `pcaClusterCountry`) — a
  country whose own median region area sits below `config.targetStateAreaKm2` gets its regions
  recursively bisected into area-balanced clusters along the principal axis of spread
  (deterministic, closed-form — no k-means-style randomness).

**2. Build projector + world origin** (`lib/projection.js`) — `config.projection` resolves to a
proj4 converter (raw `+proj=...` string, EPSG code, OGC URN, or `"WGS84"` passthrough). The
world origin is computed from the full ingested coordinate set so every downstream `x/z` stays
in a consistent frame.

**3. Project all region polygons** — every admin-1 feature's rings are projected into world-unit
`{x, z}` via `toWorldXZ`. `lib/region-union.js`'s `unionRegionParts` bulk-unions each region's
own (possibly disjoint-but-touching) source parts into their real contiguous shape before
tiling — this is what turned e.g. Greater London's 22 fragmented boroughs into 1 real region.

**4. Generate sub-tile seeds + Voronoi tiling** (`lib/voronoi.js`) — each region gets tiled into
one or more tiles via a power-diagram (weighted Voronoi) tessellation:
- **Legacy mode** (no `provinceSizing`): a flat `config.tilesPerRegion` tiles per region part,
  unweighted jittered-grid seeding.
- **Population-weighted mode** (`config.provinceSizing.targetAreaKm2` set): tile count scales
  with each region's real area; a `config.provinceSizing.anchorRatio` share of seeds are real
  GeoNames population centers (never relocated, weighted heavier in the power diagram so their
  cell bulges outward), the rest fill in via density-biased jittered seeding (denser near a real
  anchor) + Lloyd relaxation. Sea tiling reuses the same mechanism at a larger target area
  (`config.seaData.tileSizeMultiplier`).

Each seed's Voronoi cell is clipped to its region polygon (`clipVoronoiToRegion`) via
`polygon-clipping`, keeping every real disjoint fragment (a cell straddling two islands
produces two real tiles, not one merged shape or one dropped).

**Terrain typing**, per tile: `config.terrainClassification` (opt-out, runs by default) samples
a shared point grid against NOAA ETOPO 2022 (elevation/relief) and ESA WorldCover 2021 (land
cover) to classify into the full HOI4 terrain set (`plains, hills, mountain, forest, jungle,
marsh, desert, urban, water`). Set `terrainClassification: false` to fall back to the older,
coarser hand-authored `config.terrainRules` table (per-country/per-admin1-code overrides)
instead.

**5. Compute adjacency** (`lib/adjacency.js`) — the tile-level neighbor graph (gameplay:
movement, coastal detection), built independently from border-mesh line geometry (see stage 7)
to avoid a whole class of Voronoi-seam border-dashing bugs.

**6. Generate the merged tile mesh** (`lib/gltf-builders.js`'s `buildMergedTilesGltf`) — one
glTF, one primitive per country (plus one for sea), each tile's polygon triangulated via
`earcut`. If `config.demElevation` is set, a land tile's mesh is instead densified (interior
Steiner points + `poly2tri` constrained Delaunay triangulation — see `lib/mesh-densify.js`) so
real elevation relief appears *within* a tile's interior, not just at its boundary; any tile
that fails densified triangulation falls back to the plain `earcut` path automatically. Real
per-vertex normals are computed from the actual (possibly DEM-displaced) triangle geometry
(`computeTileVertexNormals`), not a flat placeholder.

**7. Generate the merged border mesh(es)** (`buildBorderGltf`) — border-mesh line geometry is
sourced from each region's own *dissolved outline* (built in stage 1, before tiling), not
reconstructed from tile-to-tile adjacency — this sidesteps the Voronoi-seam dashing problem
entirely rather than patching around it. Two separate assets:
- **State/country borders** — an edge shared by 2+ *different* regions' outlines.
- **Province borders** — an edge shared by 2+ tiles of the *same* region (the exact complement;
  the two edge sets are disjoint by construction, so they can never z-fight).

When `demSampler` is active, each border quad's endpoints (and its face normal) follow the real
terrain elevation/slope at that point, instead of sitting on a flat plane with a hardcoded
straight-up normal.

**8. Write the game data file** — `WG_..._REGION_DEFS`/`TILE_DEFS`/`COUNTRY_REGIONS`/`MAP_META`
(see [OUTPUT.md](OUTPUT.md) for the full shape) as plain `var` assignments in one JS file.
Alongside it, if `config.cityVp` is set: a per-country top-cities Victory Point table and a
capital-city-to-tile lookup, both sourced from the same GeoNames data already fetched for
province seeding (no second fetch).

**9. Update `ATTRIBUTIONS.md`** — dataset credit lines for whichever real data sources this
scenario actually used.

## `lib/` module map

| Module | Responsibility |
|---|---|
| `geometry.js` | Pure 2D polygon math: area, point-in-polygon, bbox, ring expand/simplify — no config/state dependency, shared by everything else |
| `voronoi.js` | Seeded PRNG, power-diagram Voronoi cell math, sub-tile seed generation, Voronoi-cell-vs-region clipping |
| `projection.js` | proj4 wrapper: forward/inverse projection, world-unit conversion, antimeridian handling, local-scale sampling |
| `projection-profile.js` | Auto-derives distortion-sensitive tunables (`minPolygonAreaUnits`, `expandM`, etc.) for whichever projection a scenario names, so they don't need re-tuning by hand per projection |
| `adjacency.js` | Tile-level neighbor graph + both border-mesh edge-derivation passes (state/country, province) + region-to-region shared-border-length weighting |
| `region-union.js` | Bulk-unions a region's own touching-but-separately-listed source parts into one real contiguous shape |
| `state-clustering.js` | Deterministic PCA-based geometric clustering for over-fragmented countries |
| `sea-regions.js` | Named-sea derivation (marine polygons minus land, land-subtracted, coastal-buffered) + the fixed-rectangle mesh-clip helper |
| `mesh-densify.js` | Interior Steiner-point generation + constrained Delaunay (`poly2tri`) triangulation for DEM-elevated tiles |
| `gltf-builders.js` | glTF construction: merged tiles, flat unmapped-land fill, merged border lines, real per-vertex normal computation, the shared asset-writing helper |
| `dem.js` | Windowed DEM (NOAA ETOPO 2022) raster access + bilinear elevation sampling |
| `terrain-classification.js` | Dataset-driven `terrainType` classification from real elevation + ESA WorldCover land-cover data |
| `terrain-rules.js` | The older, opt-in hand-authored per-country/admin1-code terrain table (fallback when `terrainClassification: false`) |
| `geonames.js` | GeoNames per-country bulk-dump fetch/parse (population points, capitals) |
| `admin0-fill.js` | Whole-country fallback fill for microstates/countries below the tiling threshold |
| `attributions.js` | `ATTRIBUTIONS.md` dataset-credit bookkeeping |
| `config-validate.js` | Scenario config schema/typo checklist, run before the pipeline starts |

## Design principles worth knowing before modifying this codebase

- **Explicit config always wins over an auto-derived default.** Every auto-derivation
  (`projection-profile.js`'s tunables, `terrainClassification`'s defaults) is a fallback only.
- **A scenario config field is documented at its own definition site** in `build_geo_tiles.js`,
  including *why* a default is what it is (often with a specific measured number from a real
  build), not just what it does. Read the surrounding comment before changing a constant.
- **"Generate, inspect live, adjust."** Most tunables in this codebase were calibrated against
  real generated output, not derived from first principles. Several remain preliminary; see
  [Limitations.md](../Limitations.md). A code change to a geometry constant should be verified
  against generated output, not assumed correct
  from reasoning alone — this project has a real, recorded history of numeric checks alone
  missing a visual regression caught in the unnamed 3D game engine used for validation. Other
  renderers may present the same geometry differently.
