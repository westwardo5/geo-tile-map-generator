# Scenario configuration reference

A scenario is a single JSON file, passed as `build_geo_tiles.js`'s only CLI argument. This is
the full field reference — `lib/config-validate.js`'s `FIELD_SCHEMA` is the authoritative,
machine-checked list (it's what actually rejects an unrecognized/wrong-type field), this doc
explains *behavior*, not just type.

Every path in a scenario file resolves relative to this package's own root (`build_geo_tiles.js`'s
directory), not the caller's working directory — so `node build_geo_tiles.js scenarios/x.json`
behaves the same regardless of where you run it from.

## Required

| Field | Type | Notes |
|---|---|---|
| `outputDataFile` | string | Path the generated data file is written to (see `outputFormat` below for which format(s)) |
| `outputDataVar` | string | Must be a valid JS identifier — every emitted `var` is prefixed with this (`WG_GEO` → `WG_GEO_REGION_DEFS`, etc.). Only meaningful for the JS output form |
| `geoJsonUrl` **or** `geoJsonFile` | string | Exactly one — remote fetch vs. local file. Setting both is an error (only `geoJsonUrl` would ever be used) |
| `outputFormat` | `"js"` \| `"json"` \| `"both"` | Default `"js"`. `"js"` writes the original `var WG_GEO_..._DEFS = [...]` form at exactly `outputDataFile`. `"json"` writes the same data as a plain JSON object (see [OUTPUT.md](OUTPUT.md)) — the path is always normalized to a real `.json` extension (swapped from `.js`, or appended) regardless of what `outputDataFile` itself says, so JSON content never lands in a file that looks like a `.js` file. `"both"` writes both, at `outputDataFile` (JS) and its `.json` twin |

## Data source / naming

| Field | Type | Default | Notes |
|---|---|---|---|
| `name` | string | — | Scenario display name, used in log output and `ATTRIBUTIONS.md` |
| `description` | string | — | Free text, not read by the pipeline itself |
| `dataSourceCredit` | string | — | Written into `ATTRIBUTIONS.md` for this scenario's primary dataset |
| `countryCodeField` | string | `dissolveSmallRegions.countryField` or `"iso_a2"` | GeoJSON property holding a feature's country code |
| `regionIdField` | string | `"adm1_code"` (or `"boro_cd"` for the NYC-community example scenarios) | GeoJSON property used as a region's stable id |
| `regionNameField` | string | `"name"` (or `"boro_cd"`) | GeoJSON property used as a region's display name |

## Geometry / projection

| Field | Type | Default | Notes |
|---|---|---|---|
| `projection` | string | `"EPSG:26918"` | Raw `+proj=...` string, `"EPSG:NNNN"`, an OGC URN, or `"WGS84"` (lon/lat degrees used directly as world units) |
| `metersPerUnit` | number | `200` | Real-world meters per generated world unit |
| `bboxClip` | `{minLon,maxLon,minLat,maxLat}` | — | Restricts ingestion to this box (keeps a feature if ANY part overlaps — never trims a kept feature's true shape) |
| `meshClipBounds` | `{minX,maxX,minZ,maxZ}` | derived from `bboxClip` if set, else `null` | A hard world-unit rectangle applied to every generated mesh, for clipping real-but-far-flung excluded-country/sea data |
| `excludeIds` | array | `[]` | Specific feature ids to drop outright (disputed-territory placeholder codes, known bad geometries) |
| `minPolygonAreaUnits` | number | auto-derived from `projection`/`bboxClip` (`lib/projection-profile.js`) | Post-union sliver-polygon threshold |
| `simplifyToleranceMeters` | number | `500` | Render-mesh coastline/border simplification tolerance; `0` disables |
| `expandM` | number | auto-derived | Voronoi tile-seam-closing outward offset |
| `multiPolygonStrategy` | string | `"all"` | How a MultiPolygon feature's parts are handled during ingestion |

## Region grouping / tiling

| Field | Type | Default | Notes |
|---|---|---|---|
| `dissolveSmallRegions` | object | — | See below |
| `admin0Countries` | object | — | Whole-country admin-0 sourcing for singleton-tier countries; see below |
| `fillMissingCountries` | object | — | Flat (non-tiled) fill for microstates below the tiling threshold; `{url, isoCodes}` |
| `tilesPerRegion` | number | `3` | Legacy flat per-region-part tile count, used only when `provinceSizing.targetAreaKm2` is unset |
| `provinceSizing` | object | — | Population-weighted province tiling; see below |
| `targetStateAreaKm2` | number | `null` | A country only enters geometric region-clustering if its own median region area sits below this |

### `dissolveSmallRegions`

| Field | Type | Default |
|---|---|---|
| `countryField` | string | `"iso_a2"` |
| `groupByField` | string | `"region"` |
| `microstateThresholdKm2` | number | `3000` |
| `degenerateGroupMinShareOfArea` | number | `0.7` |
| `excludeCountries` | array of country codes | `[]` |
| `countryAreaKm2` | `{ [countryCode]: number }` | — (informational reference data for calibration, not read for tiling logic directly) |

### `provinceSizing`

| Field | Type | Default |
|---|---|---|
| `targetAreaKm2` | number | `null` (unset = legacy flat `tilesPerRegion` mode) |
| `anchorRatio` | number | `0.1` |
| `lloydIterations` | number | `2` |
| `anchorWeightScale` | number | `0.15` |

### `admin0Countries`

| Field | Type | Default |
|---|---|---|
| `url` | string | — |
| `overrides` | object | `{}` |
| `stateMode.default` | `"subdivide"` \| `"single"` | `"subdivide"` |
| `stateMode.perCountry` | `{ [countryCode]: "subdivide"\|"single" }` | `{}` |

## Terrain

| Field | Type | Default | Notes |
|---|---|---|---|
| `terrainClassification` | object \| `false` | `{}` (**opt-out design — runs by default**) | See below. `false` disables it and falls back to `terrainRules` |
| `defaultTerrainType` | string | — | Fallback terrain type when `terrainRules` has no matching rule |
| `terrainRules` | array | `[]` | Only consulted when `terrainClassification: false`. Each rule: `{boroField, boroExact, terrainType}` |

### `terrainClassification`

Omit the field entirely, or set it to `{}`, to run with full defaults. Set to `false` to opt
out entirely (use the old `terrainRules` table instead).

| Field | Type | Default |
|---|---|---|
| `elevationSource` | string (URL) | `demElevation.source` if set, else the standard ETOPO 2022 URL |
| `worldCoverBaseUrl` | string | ESA WorldCover 2021 S3 bucket base URL |
| `worldCoverOverviewTargetMetersPerPx` | number | `300` |
| `gridSpacingUnits` | number | `9000 / metersPerUnit` (a ~9km real-world sample spacing) |
| `thresholds.urbanBuiltUpFrac` | number | `0.6` |
| `thresholds.urbanPopulationFloor` | number | `150000` |
| `thresholds.mountainElevM` | number | `1500` |
| `thresholds.mountainReliefM` | number | `400` |
| `thresholds.marshWetlandFrac` | number | `0.55` |
| `thresholds.forestTreeCoverFrac` | number | `0.6` |
| `thresholds.desertBareFrac` | number | `0.6` |
| `thresholds.hillsReliefM` | number | `100` |
| `thresholds.hillsElevM` | number | `300` |

When both `demElevation` and `terrainClassification` are active with the same effective
`elevationSource` over the same bbox, the pipeline reuses the already-fetched DEM window
instead of fetching it twice.

## Sea

| Field | Type | Default | Notes |
|---|---|---|---|
| `seaData` | object | unset = no sea tiling at all | |
| `seaData.marineUrl` | string | — | Natural Earth marine-polygon dataset URL |
| `seaData.minSeaRegionAreaUnits` | number | auto-derived | Sliver threshold for derived sea polygons |
| `seaData.tileSizeMultiplier` | number | `4` | Sea tiles target this many times land's average tile area |
| `seaData.coastalBufferKm` | number | `8` | Outward buffer applied to marine polygons before subtracting land, to close gaps where the marine dataset's own edge is coarser than the real coastline. **Do not raise this casually** — a 16 km trial reduced a known coverage gap but created excessively dense, jagged coastline borders; larger values may also create slivers in narrow fjords. See [Limitations.md](../Limitations.md); validate both numerical coverage and generated border geometry before changing this default. |
| `seaData.seaBboxMarginUnits` | number | derived from realized land extent | Margin added to the sea-derivation clip rectangle |

## Borders

| Field | Type | Default |
|---|---|---|
| `borderWidth` | number | `0.15` |
| `provinceBorderWidth` | number | `borderWidth * 0.4` |
| `provinceBorderColor` | `[r,g,b]` (0-1) | `[0.18, 0.18, 0.18]` |
| `maxBorderEdgeLengthUnits` | number | auto-derived | Edges longer than this are treated as stray cross-sea artifacts and skipped |

## DEM elevation (opt-in)

| Field | Type | Default | Notes |
|---|---|---|---|
| `demElevation` | object | unset = flat mesh | Omit entirely for a flat, non-DEM build |
| `demElevation.source` | string (URL) | — required | ETOPO 2022 (or compatible) GeoTIFF URL |
| `demElevation.verticalExaggeration` | number | `25` | Applied to real elevation for the *position* mesh (real relief is otherwise imperceptible at typical `metersPerUnit`) |
| `demElevation.normalExaggeration` | number | `min(4, verticalExaggeration)` | A separate, milder exaggeration used only for lighting normals — using the full position exaggeration for normals too was measured to put a large share of steep-terrain vertices past 60° slope |
| `demElevation.epsDeg` | number | `0.001` | Finite-difference step for local-scale sampling |
| `demElevation.interiorGridSpacingUnits` | number | **required, no default** | Interior Steiner-point spacing for densified triangulation |
| `demElevation.coastalTaperDistanceUnits` | number | `interiorGridSpacingUnits * 2` | |

See [Limitations.md](../Limitations.md) for known DEM geometry defects before relying on this
feature for production use.

## City VP / capitals (opt-in)

| Field | Type | Default |
|---|---|---|
| `cityVp` | object | unset = no `WG_CITY_VP`/`WG_CITY_CAPITALS` output |
| `cityVp.populatedPlacesUrl` | string | — |
| `cityVp.outputFile` | string | — |
| `cityVp.capitalsOutputFile` | string | — |
| `cityVp.minPopulation` | number | — |
| `cityVp.logBase` | number | — |

## Output paths

| Field | Type | Default |
|---|---|---|
| `assetsDir` | string | `./output/library` |
| `attributionsFile` | string | `./output/ATTRIBUTIONS.md` |
| `assetPathPrefix` | string | `""` |
| `tilesDirName` | string | `"wg-tiles-" + <scenario-filename-slug>` |
| `bordersDirName` | string | `"wg-borders-" + <scenario-filename-slug>` |
| `provinceBordersDirName` | string | `"wg-province-borders-" + <scenario-filename-slug>` |
| `unmappedLandDirName` | string | `"wg-unmapped-" + <scenario-filename-slug>` |

Two or more scenarios can be pointed at the exact same output paths deliberately (see
`scenarios/europe_ne_admin1.json` and `scenarios/europe_ne_admin1_dem_test.json`, which share
canonical paths so either build becomes "the" data a downstream consumer loads, with no manual
copy step) — just be aware that whichever one you build last wins.
