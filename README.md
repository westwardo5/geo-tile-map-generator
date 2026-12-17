# geo-tile-mapgen

Engine-agnostic GeoJSON → tile/border mesh build pipeline for grand-strategy maps.
![Example of Pipeline Product](screenshots/example.png)
Feeds a scenario config (a bounding box, a data source, and a set of tunables) through a
pipeline that fetches real-world geographic data (Natural Earth admin boundaries, marine
polygons, GeoNames populated places, NOAA ETOPO elevation, ESA WorldCover land cover) and
produces:

- Per-tile glTF meshes (province/tile polygons, optionally DEM-elevated) — a standard format
  Unity, Unreal, Godot, Three.js, Babylon.js, and most other engines load natively or via a
  built-in importer
- A merged border-line mesh (state/country and, separately, intra-region province borders)
- A data file describing every region/tile, written in **both** a JS-var form (`var
  WG_GEO_..._DEFS = [...]`, or whatever `outputDataVar` you choose — for a toolchain that can
  load/eval a JS file directly) **and** a plain-JSON form (`.json`, same content — for
  literally anything else). This package has no rendering/engine dependency of its own.

**Status: early alpha.** The pipeline is functional and has been used to generate real,
multi-thousand-tile maps. Review [Limitations.md](Limitations.md) for known geometry, data-source,
and verification gaps before relying on output in production.

## Install

Requires Node.js 20.9 or later.

```sh
npm install
```

## Quick start

```sh
node build_geo_tiles.js scenarios/nyc_community.json
```

or

```sh
npm run build
```

This runs the bundled `nyc_community.json` scenario (a single-city example with no sea tiles or
DEM-elevated mesh) and writes its output under `./output/`. Terrain classification is enabled by
default and may fetch elevation and land-cover data over the network.

For a full, real-world example, see `scenarios/europe_ne_admin1.json` (a multi-country Europe
map with dissolved admin regions, population-weighted province tiling, real DEM elevation, sea
tiles, and dataset-driven terrain classification) — the fullest worked example in this repo.

## How a scenario works

A scenario is one JSON file passed as the sole CLI argument. At minimum:

```json
{
  "outputDataFile": "./output/my_map/wg_geo_data.js",
  "outputDataVar": "WG_GEO",
  "geoJsonUrl": "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_1_states_provinces.geojson"
}
```

`outputDataFile` and `outputDataVar` are always required; exactly one of `geoJsonUrl` (fetch a
remote GeoJSON) or `geoJsonFile` (read a local one) is required too. Every other field is
optional and has a documented default. A hand-rolled config validator
(`lib/config-validate.js`) runs automatically before the pipeline does anything else — it
checks every recognized field's type and flags unrecognized top-level keys (almost always a
typo) with a specific error message, instead of failing deep inside tessellation code with a
stack trace.

## Documentation

| Doc | Covers |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Pipeline stage-by-stage walkthrough, what each `lib/` module is responsible for, and the design principles this codebase actually follows |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Full field-by-field scenario config reference — every field, its type, its default, and its behavior |
| [docs/OUTPUT.md](docs/OUTPUT.md) | The full generated data-file and glTF-asset contract, field by field |
| [Limitations.md](Limitations.md) | Known unresolved geometry, scale, data-source, and verification limitations |

This package doesn't assume any particular engine. Output is standard glTF meshes (loadable by
Unity, Unreal, Godot, Three.js, Babylon.js, or anything else with a glTF importer) plus a plain
data file describing every region/tile — see [docs/OUTPUT.md](docs/OUTPUT.md) for both the
JS-var and plain-JSON forms it's written in, and pick whichever your engine/toolchain can load
more directly.

## Running tests

```sh
npm test
```

Runs the unit-test suite (Node's built-in `node:test` runner, no extra dependency) covering
the pure geometry/projection primitives and the DEM tile-mesh pipeline
(`lib/geometry.js`, `lib/voronoi.js`, `lib/projection.js`, `lib/adjacency.js`,
`lib/mesh-densify.js`, `lib/gltf-builders.js`, `lib/dem.js`, `lib/region-union.js`,
`lib/sea-regions.js`, `lib/projection-profile.js`, `lib/config-validate.js`). Modules doing
live network/file I/O (`lib/geonames.js`, `lib/admin0-fill.js`, the network-fetch paths of
`lib/dem.js`/`lib/terrain-classification.js`) aren't covered by this suite yet — see
[Limitations.md](Limitations.md).

## Regenerating country colors

`country_colors.json` (the default per-country map palette, derived from Millennium Dawn with a
flag-color fallback for full worldwide coverage) is a committed, pre-built
data file — a normal build never regenerates it. If you want to change the source palette:

```sh
npm run build:colors
```

See `country_colors/build_country_colors.js`'s own header for the pluggable source adapters
(`millennium-dawn` default, `hoi4-blocks` for any compatible mod's `colors.txt`,
`iso-json` for a fully custom hand-authored palette).

## License

The original software is licensed under the [MIT License](LICENSE). Some bundled data and
generated output have separate source-specific terms: the `country_colors.json` palette is
derived from Millennium Dawn (CC BY-SA 4.0) and `flag-icons` (MIT); the
Budapest scenario includes OpenStreetMap-derived data (ODbL 1.0). Scenario-generated output may
also use third-party datasets under their own licenses. Review each scenario's attribution output
and source terms before redistributing generated data.

Generated output may embed data from third-party sources (Natural Earth, NOAA ETOPO, ESA
WorldCover, GeoNames, Millennium Dawn) under their own licenses regardless — see the
`attributionsFile` a build writes (default `ATTRIBUTIONS.md`) for the specific credits a given
scenario's output requires.
