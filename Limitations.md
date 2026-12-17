# Limitations

These are known, unresolved limitations of the map-generation pipeline. They are not release
blockers for an alpha, but generated maps should be checked for the cases below before production
use.

## Geometry and coverage

- **A narrow DEM triangulation crack remains possible.** One measured tile had a mesh area about
  14% smaller than its source polygon despite showing no holes in a 0.15-unit sampling scan. The
  gap is likely narrower than that scan's spacing. The specific tile and its triangulation should
  be checked with finer sampling or by comparing mesh edges to the source boundary.
- **The Lofoten/Nordland coastline still has a small land/sea coverage gap.** The 8 km coastal
  buffer remains the default: a 16 km buffer reduced measured uncovered points by about 84%, but
  produced excessively dense, jagged coastline borders. A more selective buffering approach is
  needed; any proposed default change needs both numerical coverage checks and visual inspection.
- **A separate coverage hole is confirmed near Lofoten.** A dense polygon-coverage scan found
  points claimed by no tile in an area approximately `x:239-254, z:440-455`. The cause may be a
  clipped Voronoi-cell gap, a discarded sliver, or a land/sea boundary issue; it has not been
  isolated.
- **Some geographic source features may be omitted by configured area thresholds.** Small
  standalone polygons can be filtered out by `minPolygonAreaUnits`; inspect outputs when working
  with microstates, small islands, or fragmented coastlines. Gibraltar is not represented in the
  bundled Europe example's tile or flat-fill output.

## Scale and algorithm calibration

- **High-count land tessellations need more stress testing.** Area-scaled multi-tile regions have
  not been exhaustively checked for degenerate Voronoi cells at large counts. Build-time
  performance at high land-tile counts also needs measurement.
- **Anchor-weight calibration has had a residual tile-count miss.** In a recorded Europe build,
  reducing the anchor weight fixed 94 of 95 degenerate cells, but one region in Catalunya still
  generated 12 of 13 requested tiles. The fix has not been exhaustively verified across maps and
  parameter combinations.
- **Province-border presentation is not visually verified.** A separate mesh is generated for
  boundaries between tiles in the same region, but its width, color, and rendering need
  confirmation in the unnamed 3D game engine used for validation. Other renderers may present it
  differently.
- **Several clustering and tiling values remain initial calibrations.** In particular,
  `provinceSizing.targetAreaKm2`, `provinceSizing.anchorRatio`,
  `provinceSizing.lloydIterations`, `provinceSizing.anchorWeightScale`,
  `targetStateAreaKm2`, `dissolveSmallRegions.microstateThresholdKm2`,
  `dissolveSmallRegions.degenerateGroupMinShareOfArea`, and
  `seaData.tileSizeMultiplier` have been tested against representative maps but not exhaustively
  validated across all geographies.
- **Country-level clustering has limited shape coverage.** The PCA-based grouping has not been
  specifically stress-tested on very elongated or highly fragmented archipelago countries.
- **Source changes can affect repeatability.** GeoNames and other remote datasets are fetched at
  build time without a cache or snapshot mechanism, so names and generated output may change as
  upstream data changes. Natural Earth GeoJSON and GeoNames downloads are not spatially indexed;
  larger builds may download and parse substantially more data than their bounding box needs.
  There is no general cache, retry, or offline mode.
- **City points can resolve into an adjacent region's tile.** Point-in-polygon assignment follows
  the geometry; a city close to a region boundary may not resolve to the tile associated with its
  own named region; one recorded case placed Skopje in neighboring Polog. Population totals are
  sums of GeoNames settlement points, not census counts,
  and regions without a matching point can report zero. City and capital entries that do not
  resolve to a tile are omitted.
- **Multiple projections in one run are unsupported.** A scenario selects one projection;
  generating alternate projections requires separate builds and scenario configurations.

## Verification coverage

- Automated tests focus on pure geometry and mesh-building logic. Network and file-I/O paths,
  including GeoNames, admin-0 fill, and remote DEM/terrain-data fetching, do not have equivalent
  automated integration coverage.
- DEM triangulation and coastal geometry have known edge cases that unit tests do not represent
  comprehensively. Validate generated meshes and coverage for the target geography before relying
  on them in production.
- Mapped/unmapped border geometry has not been visually confirmed in the unnamed 3D game engine
  used for validation; other renderers may present it differently.
- Some terrain-classification thresholds were calibrated on representative European regions and
  have not been exhaustively checked worldwide.

## Deferred tooling

- There is no interactive editor for choosing region-dissolve, country fallback, and exclusion
  settings. These decisions are currently configured in each scenario JSON file.
- Chokepoint-aware seed placement remains future work.
