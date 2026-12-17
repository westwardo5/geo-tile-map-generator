# Changelog

Format loosely follows [Keep a Changelog](https://keepachangelog.com/). This package doesn't
have a real release history yet — `0.1.0-alpha` is the first point this was assessed and
brought toward alpha-readiness as a standalone package; see [Limitations.md](Limitations.md)
for remaining known gaps.

## 0.1.0-alpha — initial alpha readiness pass

### Added
- Full unit-test suite (`node:test`, no new dependency) covering every pure/geometry-adjacent
  module and the DEM tile-mesh pipeline.
- Scenario config validator (`lib/config-validate.js`) — catches an unrecognized/wrong-type
  field with a specific diagnostic instead of a stack trace deep inside the pipeline.
- `README.md` and `docs/ARCHITECTURE.md`/`CONFIGURATION.md`/`OUTPUT.md` — this package had no
  user-facing documentation before this pass.
- `config.outputFormat` (`"js"` | `"json"` | `"both"`, default `"js"`) — the generated data
  file can now also (or instead) be written as plain JSON, loadable by any engine/language
  without a JS-eval-capable loader. Default is fully backward compatible.
- `country_colors/build_country_colors.js` promoted from a maintainer-only side script to a
  shipped package tool: pluggable primary color-source adapters (`millennium-dawn` default,
  `hoi4-blocks` for any other HOI4-style mod, `iso-json` for a fully custom palette), with
  graceful degradation (not a hard crash) if `sharp`/`flag-icons` are unavailable.
- `config.terrainClassification` is now opt-**out** (runs by default with sensible auto-derived
  defaults) instead of opt-in, replacing the older hand-authored `terrainRules` table as the
  default terrain-typing mechanism. `terrainClassification: false` opts back out.

### Fixed
- Two real DEM-densification triangulation defects (`lib/mesh-densify.js`): a boundary-vertex
  shift near a fixed interior point could blow up a triangle's area up to ~84x (the documented
  "white streak" mechanism), and an interior Steiner point could land numerically on top of a
  boundary edge (a known `poly2tri` fragility). Both reproduced and fixed with regression tests.
- Border-mesh normals (`lib/gltf-builders.js`'s `buildBorderGltf`) were hardcoded to a flat
  "straight up" vector regardless of actual DEM slope, so a border climbing real terrain shaded
  identically to a flat one. Now computed from the real (DEM-sampled) quad geometry.
- A real duplicate-fetch bug: with terrain classification now running by default alongside
  `config.demElevation`, the exact same ETOPO elevation raster was being fetched twice
  (independently, for two different purposes) — now reused instead of re-fetched, which was
  also a real contributor to a live pipeline crash under repeated builds.
- Repo hygiene: removed a stray accidental `nul` file, gitignored `/scratch_out/`, fixed
  `country_colors/build_country_colors.js`'s undeclared `sharp`/`flag-icons` dependencies.

### Changed
- `seaData.coastalBufferKm`'s default was tried at 16km (from 8km) to close a real Lofoten/
  Nordland 2D coverage gap, then **reverted back to 8km** after a capture in the unnamed 3D game
  engine used for validation (not caught by the numeric coverage check alone) showed a severe
  border-mesh rendering regression in that archipelago. Other renderers may behave differently.
  16km remains available as an explicit override. See [Limitations.md](Limitations.md) for the
  remaining coverage gap and validation notes.
- `terrainClassification.thresholds.urbanPopulationFloor` raised 50000 -> 150000 — the original
  value was measured to over-classify tiles as "urban" at this pipeline's
  typical tile size. Verified live on a full rebuild: Bavaria's urban-tile share 38% -> 14%,
  all-Germany 48% -> 24%, all-Italy 44% -> 13% — all now read as plausible for real geography.

### Known limitations (see [Limitations.md](Limitations.md) for details)
- A third, distinct DEM-triangulation mechanism (a thin crack too narrow for standard point-
  sampling to detect) still affects at least one known real tile shape.
- The original Lofoten/Nordland 2D coverage gap (8km-default baseline) remains open.
- No caching/retry/offline mode for the pipeline's live network data fetches.
- No automated test coverage yet for the network/file-I/O modules (`lib/geonames.js`,
  `lib/admin0-fill.js`, the fetch paths of `lib/dem.js`/`lib/terrain-classification.js`).
