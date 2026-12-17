// Builds ../country_colors.json: one culturally-relevant RGB color per ISO 3166-1 alpha-2
// country code, used by build_geo_tiles.js to color map tiles per-country instead of
// per-terrain.
//
// This script (and its pluggable --source-type adapters below) is a package tool for
// regenerating country_colors.json from any data source -- not part of build_geo_tiles.js's
// own pipeline, which only ever reads the committed country_colors.json as a plain data file
// (fitting this project's "generate from data" philosophy: this palette can be regenerated the
// same way the main pipeline regenerates terrain/elevation/naming from real datasets, instead
// of only ever being a hand-edited static file). `npm run build:colors` (or
// `node country_colors/build_country_colors.js` directly) re-runs it; the output stays a
// committed, checked-in default that a normal `node build_geo_tiles.js` build never regenerates
// or fetches on its own.
//
// Uses `sharp` + `flag-icons` (regular dependencies) ONLY for the flag-color fallback path
// below -- both are lazily required inside dominantFlagColor()/getFlagIconsDir(), not at
// module load, and every call site degrades gracefully (falls back to
// FALLBACK_COUNTRY_COLOR, warns once) if either is missing or fails to load for any reason
// (an unsupported platform's sharp prebuild, a stripped-down install, etc.) -- matches this
// pipeline's existing "a bad WorldCover tile degrades to 'other' with a warning, never crashes
// the whole build" convention (lib/terrain-classification.js). A --source-type iso-json run
// whose palette already covers every country of interest never needs either dependency to
// actually succeed, since dominantFlagColor is only ever called for codes the primary source
// left unresolved.
//
// Primary (default) source: `--source-type millennium-dawn`, the Millennium Dawn HOI4 mod's
// common/countries/colors.txt (https://github.com/MillenniumDawn/Millennium-Dawn, CC BY-SA 4.0,
// "Millennium Dawn Development Team") -- a modern-day country roster/palette. Millennium Dawn
// uses its own HOI4-style 3-4 letter tags (verified live against common/country_tags/
// 00_countries.txt, NOT assumed from vanilla convention -- e.g. Millennium Dawn's SLO is
// Slovakia and SLV is Slovenia, the reverse of some other mods; NRY not NOR for Norway; SOV is
// repurposed for modern Russia). HOI4_TAG_TO_ISO_A2 below is that verified mapping, scoped to
// the countries the ../scenarios/europe_ne_admin1.json scenario's countryAreaKm2 roster
// actually uses.
//
// Other primary sources (pluggable, Millennium Dawn stays the default when --source-type is
// omitted):
//   --source-type hoi4-blocks   Any other HOI4-style mod's colors.txt (same
//                               `TAG = { color = rgb{...} }` block grammar many mods share) --
//                               pass --source <url-or-path> for that mod's file and --tag-map
//                               <path-to-json> for its own TAG -> ISO-3166-1-alpha-2 mapping
//                               (a plain JSON object). Without --tag-map, falls back to the
//                               built-in Millennium Dawn tag table, which is almost certainly
//                               wrong for a different mod's tags -- always pass one.
//   --source-type iso-json      A fully custom palette with no tag-mapping step at all: a plain
//                               `{ "<iso-a2>": [r,g,b 0-255], ... }` JSON file or URL, passed
//                               via --source. The simplest way to plug in a hand-authored or
//                               externally-exported palette.
//
// Fallback source (always applied, regardless of --source-type, for any ISO code the primary
// source didn't resolve): a dominant-color histogram sampled from the country's real flag
// (flag-icons, MIT) -- e.g. Gibraltar under the default source, and every non-European country
// when this is run against ../scenarios/world_countries.json. This gives full worldwide
// coverage without requiring a hand-authored mapping for every country on Earth.
//
// Usage:
//   node country_colors/build_country_colors.js
//   node country_colors/build_country_colors.js --source-type millennium-dawn --source <local-colors.txt-path>
//   node country_colors/build_country_colors.js --source-type hoi4-blocks --source <other-mod-colors.txt> --tag-map <tag-map.json>
//   node country_colors/build_country_colors.js --source-type iso-json --source <palette.json-or-url>

"use strict";

const fs = require("fs");
const path = require("path");

const OUT_FILE = path.join(__dirname, "..", "country_colors.json");

// Lazily resolves flag-icons' flag directory, memoized after the first call (successful or
// not) -- see module header for why this isn't a top-level `require`/`require.resolve`. Returns
// null (with a one-time warning) instead of throwing if flag-icons isn't installed/resolvable.
let flagIconsDirResult; // undefined = not yet attempted
function getFlagIconsDir() {
  if (flagIconsDirResult !== undefined) return flagIconsDirResult;
  try {
    flagIconsDirResult = path.join(path.dirname(require.resolve("flag-icons/package.json")), "flags", "4x3");
  } catch (e) {
    console.warn("country_colors: 'flag-icons' unavailable (" + e.message + ") -- flag-color fallback disabled; " +
      "output limited to whatever the primary --source-type resolved.");
    flagIconsDirResult = null;
  }
  return flagIconsDirResult;
}
const MD_COLORS_URL =
  "https://raw.githubusercontent.com/MillenniumDawn/Millennium-Dawn/master/common/countries/colors.txt";

const FALLBACK_COUNTRY_COLOR = [0.35, 0.35, 0.38]; // distinct from water blue / unmapped-land gray

// In the unnamed 3D game engine used to validate this package, the final display pass applies
// pow(tonemapped, 1/2.2), so glTF baseColorFactor/emissiveFactor values are expected as LINEAR
// light. This describes that observed render path; other renderers may behave differently. Both
// color sources here (Millennium Dawn's colors.txt rgb{} triplets, and flag-icon PNG/SVG pixel
// data) are sRGB-gamma-encoded 0-255 values -- the same convention a browser CSS swatch displays
// directly with no extra transform. Normalizing them with a plain `/255` and baking that straight
// into the glTF material factors produced a second gamma transform in that engine, brightening
// and hue-shifting colors (most visibly Millennium Dawn Italy rgb(0,146,70), which appeared
// turquoise/cyan-shifted there). An isolated unlit reference primitive reproduced the same shift
// with the naive `/255` value, while the sRGB-decoded output did not. WG_TERRAIN_COLORS /
// FALLBACK_COUNTRY_COLOR / UNMAPPED_LAND_COLOR in build_geo_tiles.js are deliberately NOT touched:
// they are hand-authored small fractions tuned by eye against that engine's render path, not
// derived from an external 0-255 sRGB source. Validate these colors in other renderers separately.
function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function srgb255ToLinear(rgb255) {
  return rgb255.map(v => srgbToLinear(v / 255));
}

// ---- Millennium Dawn TAG -> ISO 3166-1 alpha-2, verified live against common/country_tags/
// 00_countries.txt (2026-07-22) -- see header comment. Gibraltar has no Millennium Dawn tag
// (not modeled as a separate country) and is deliberately omitted -- it falls back to its flag.
// This is the DEFAULT tag map for the `hoi4-blocks` adapter (and therefore for the
// `millennium-dawn` alias); pass --tag-map to use a different mod's own tag scheme instead.
const HOI4_TAG_TO_ISO_A2 = {
  ENG: "gb", FRA: "fr", GER: "de", ITA: "it", SPR: "es", POL: "pl", SWE: "se",
  NRY: "no", FIN: "fi", ROM: "ro", BUL: "bg", GRE: "gr", HUN: "hu", POR: "pt",
  CZE: "cz", SER: "rs", IRE: "ie", LAT: "lv", LIT: "lt", CRO: "hr", BOS: "ba",
  SLO: "sk", SWI: "ch", DEN: "dk", HOL: "nl", AUS: "at", EST: "ee", BEL: "be",
  SLV: "si", ALB: "al", FYR: "mk", MNT: "me", KOS: "xk", LUX: "lu", MLT: "mt",
  CYP: "cy", LIC: "li", ADO: "ad", MNC: "mc", SMA: "sm", HLS: "va", ICE: "is",
  TUR: "tr", SOV: "ru", BLR: "by", UKR: "ua", MLV: "md", GEO: "ge", ARM: "am",
  AZE: "az",
};

// ---- Generic HOI4-style `colors.txt` block parser -----------------------------------------
// Blocks look like:  TAG = { color = rgb { R G B }  color_ui = rgb { R G B } }  -- the same
// grammar Millennium Dawn and many other HOI4 mods share, so this parser is not MD-specific.
// Prefer `color` -- the mod's actual political/strategic-map color for that country -- over
// `color_ui` (a separate, brighter variant meant for topbar flags / focus tree / UI chrome, not
// the map). A side-by-side comparison of all 50 Millennium Dawn countries this project uses
// (color_ui runs ~9pt lighter on average at the same saturation, and a few flip hue family
// entirely -- Croatia navy vs pale yellow, Ukraine blue vs orange) confirmed color_ui reads
// brighter but not more "correct" -- color is the one real players see painted across that
// country's territory, which is the better thematic fit for this project's own political map.
// Falls back to `color_ui` if `color` is absent, and skips a tag entirely if neither is in plain
// "rgb { r g b }" form (e.g. an hsv{} color -- none of the Millennium Dawn tags this project
// needs use that form, verified during extraction; a different mod could vary).
function parseHoi4Blocks(text) {
  const colors = {}; // TAG -> [r,g,b] 0-1
  const blockRe = /(\w+)\s*=\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g;
  let m;
  while ((m = blockRe.exec(text))) {
    const tag = m[1];
    const body = m[2];
    const rgbRe = /(color_ui|color)\s*=\s*rgb\s*\{\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\}/g;
    let best = null;
    let rm;
    while ((rm = rgbRe.exec(body))) {
      const entry = { key: rm[1], rgb: [Number(rm[2]), Number(rm[3]), Number(rm[4])] };
      if (entry.key === "color") { best = entry; break; } // prefer color, stop looking
      if (!best) best = entry; // keep color_ui as a candidate until/unless color shows up
    }
    if (best) colors[tag] = srgb255ToLinear(best.rgb);
  }
  return colors;
}

// Loads text from a URL or a local file path -- used for both a source's own colors.txt/JSON
// and (indirectly) for --source overrides of any adapter. Treats anything starting with
// "http://"/"https://" as a URL, everything else as a local path.
async function loadText(source, label) {
  if (/^https?:\/\//i.test(source)) {
    console.log(`Fetching ${label} from`, source);
    const res = await fetch(source);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${label} from ${source}`);
    return res.text();
  }
  console.log(`Loading ${label} from local file:`, source);
  return fs.readFileSync(source, "utf8");
}

// ---- Pluggable primary-source adapters -----------------------------------------------------
// Each adapter resolves { result: { iso -> [r,g,b] 0-1 }, hits, label } from CLI-supplied
// --source/--tag-map overrides. `millennium-dawn` (the default) is a thin alias over
// `hoi4-blocks` with Millennium Dawn's own URL + tag map as its defaults -- overriding --source
// and/or --tag-map on `hoi4-blocks` (or `millennium-dawn`) points the exact same block-format
// parser at any other HOI4-style mod's colors.txt.
const SOURCE_ADAPTERS = {
  "hoi4-blocks": {
    async resolve({ sourceOverride, tagMapOverride }) {
      const text = await loadText(sourceOverride || MD_COLORS_URL, "HOI4-style colors.txt");
      const colorsByTag = parseHoi4Blocks(text);
      const tagMap = tagMapOverride
        ? JSON.parse(fs.readFileSync(tagMapOverride, "utf8"))
        : HOI4_TAG_TO_ISO_A2;
      const result = {};
      let hits = 0;
      for (const [tag, iso] of Object.entries(tagMap)) {
        const rgb = colorsByTag[tag];
        if (rgb) { result[iso.toLowerCase()] = rgb; hits++; }
        else console.warn(`  tag '${tag}' (${iso}) not found in source -- will fall back to flag`);
      }
      return { result, hits, label: "hoi4-blocks" };
    },
  },
  "iso-json": {
    async resolve({ sourceOverride }) {
      if (!sourceOverride) {
        throw new Error("--source-type iso-json requires --source <path-or-url> (a JSON file/URL of { \"<iso-a2>\": [r,g,b 0-255], ... })");
      }
      const text = await loadText(sourceOverride, "iso-json palette");
      const raw = JSON.parse(text);
      const result = {};
      for (const [iso, rgb255] of Object.entries(raw)) result[iso.toLowerCase()] = srgb255ToLinear(rgb255);
      return { result, hits: Object.keys(result).length, label: "iso-json" };
    },
  },
};
SOURCE_ADAPTERS["millennium-dawn"] = SOURCE_ADAPTERS["hoi4-blocks"]; // alias, same defaults

// Lazily resolves sharp, memoized after the first call (successful or not) -- see module header
// for why this isn't a top-level `require`. Returns null (with a one-time warning) instead of
// throwing if sharp isn't installed or fails to load (e.g. no prebuilt binary for this
// platform/arch).
let sharpModuleResult; // undefined = not yet attempted
function getSharp() {
  if (sharpModuleResult !== undefined) return sharpModuleResult;
  try {
    sharpModuleResult = require("sharp");
  } catch (e) {
    console.warn("country_colors: 'sharp' unavailable (" + e.message + ") -- flag-color fallback disabled; " +
      "output limited to whatever the primary --source-type resolved.");
    sharpModuleResult = null;
  }
  return sharpModuleResult;
}

// ---- Fallback: dominant-color histogram sampled from the real flag --------------------------
// A plain pixel average washes a striped/tricolor flag out to a muddy gray (e.g. the UK's red/
// white/blue averages toward purplish gray) -- picking the most frequent non-neutral color
// instead keeps a vivid, recognizable national accent color.
async function dominantFlagColor(iso, flagIconsDir) {
  const svgPath = path.join(flagIconsDir, iso + ".svg");
  if (!fs.existsSync(svgPath)) return null;

  const sharp = getSharp();
  if (!sharp) return null;

  const { data, info } = await sharp(svgPath, { density: 384 })
    .resize(32, 24, { fit: "fill" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const buckets = new Map(); // quantized "r,g,b" -> { count, r, g, b }
  const BUCKET = 32; // quantization step per channel
  for (let i = 0; i < data.length; i += info.channels) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (r > 235 && g > 235 && b > 235) continue; // near-white
    if (r < 20 && g < 20 && b < 20) continue;    // near-black
    const key = [r / BUCKET | 0, g / BUCKET | 0, b / BUCKET | 0].join(",");
    let bucket = buckets.get(key);
    if (!bucket) { bucket = { count: 0, r: 0, g: 0, b: 0 }; buckets.set(key, bucket); }
    bucket.count++; bucket.r += r; bucket.g += g; bucket.b += b;
  }
  if (buckets.size === 0) return null; // flag is entirely near-white/near-black

  let bestKey = null, best = null;
  for (const [key, bucket] of buckets) {
    if (!best || bucket.count > best.count) { best = bucket; bestKey = key; }
  }
  return srgb255ToLinear([best.r / best.count, best.g / best.count, best.b / best.count]);
}

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : null;
}

async function main() {
  const sourceType = argValue("--source-type") || "millennium-dawn";
  const sourceOverride = argValue("--source");
  const tagMapOverride = argValue("--tag-map");

  const adapter = SOURCE_ADAPTERS[sourceType];
  if (!adapter) {
    console.error(`Unknown --source-type '${sourceType}'. Valid: ${Object.keys(SOURCE_ADAPTERS).join(", ")}`);
    process.exit(1);
  }

  const { result: primaryColors, hits, label } = await adapter.resolve({ sourceOverride, tagMapOverride });

  const result = { ...primaryColors };
  let flagFallbacks = 0, unresolved = 0;

  // Full worldwide coverage: every ISO code flag-icons ships (2-letter codes only -- excludes
  // regional/organization flags like asean/arab/cefta and GB sub-flags like gb-eng, which are
  // 3+ letters; "eu"/"un" (organization flags) and "xx" (flag-icons' placeholder "unknown flag")
  // all happen to also be exactly 2 letters, so they need an explicit exclusion instead).
  // Skipped entirely (own warning already printed by getFlagIconsDir) if flag-icons isn't
  // resolvable -- output is then limited to whatever the primary --source-type resolved.
  const flagIconsDir = getFlagIconsDir();
  if (flagIconsDir) {
    const NON_COUNTRY_CODES = new Set(["eu", "un", "xx"]);
    const isoFiles = fs.readdirSync(flagIconsDir)
      .filter(f => /^[a-z]{2}\.svg$/.test(f))
      .map(f => f.slice(0, 2))
      .filter(iso => !NON_COUNTRY_CODES.has(iso));

    for (const iso of isoFiles) {
      if (result[iso]) continue; // already resolved via the primary source
      const flagColor = await dominantFlagColor(iso, flagIconsDir);
      if (flagColor) { result[iso] = flagColor; flagFallbacks++; }
      else { result[iso] = FALLBACK_COUNTRY_COLOR; unresolved++; }
    }
  }

  // Plain JSON (no comment header -- build_geo_tiles.js loads this via require(), which parses
  // strict JSON; a leading comment would break that). Source/license attribution lives in
  // this script's own header comment above instead.
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(result, Object.keys(result).sort(), 2) + "\n");

  console.log(`Wrote ${OUT_FILE}`);
  console.log(`  ${hits} countries from ${label}, ${flagFallbacks} from flag fallback, ${unresolved} unresolved (neutral gray)`);
}

main().catch(err => { console.error(err); process.exit(1); });
