// lib/config-validate.js — lightweight scenario-config schema check, run once at startup
// before any pipeline stage touches config. Not a full JSON-schema validator (no new
// dependency) -- a hand-rolled checklist matching this project's own "fail fast with a
// specific, actionable diagnostic" convention (see lib/projection-profile.js's
// assertDomainValidity for the same style). Catches a wrong type or an unrecognized top-level
// key (the single most common scenario-authoring mistake: a typo'd field name that silently
// does nothing) before it can fail confusingly deep inside tessellation/adjacency code.
//
// Deliberately shallow on nested blocks (dissolveSmallRegions, seaData, demElevation, etc.):
// checks that a present block is the right top-level TYPE (object/array/etc.), not every one
// of its own sub-fields -- the full nested surface is large and already documented per-field
// in comments throughout build_geo_tiles.js; a typo'd top-level key is the failure mode this
// module is scoped to catch, not a typo three levels deep.

"use strict";

// name -> { type: "string"|"number"|"boolean"|"object"|"array", required?: bool }
// type is checked against typeof (or Array.isArray for "array"); required fields are checked
// for presence separately in validateConfig so the "missing" and "wrong type" messages differ.
const FIELD_SCHEMA = {
  // Required
  outputDataFile: { type: "string", required: true },
  outputDataVar: { type: "string", required: true },
  // outputFormat is deliberately NOT listed here -- valid values are the specific strings
  // "js"/"json"/"both", checked separately below (same pattern as terrainClassification's
  // special false|object contract) -- a generic "string" type check would accept any string,
  // including a typo like "JSON" or "jsonn".

  // Data source (one of geoJsonUrl/geoJsonFile expected, checked separately below)
  geoJsonUrl: { type: "string" },
  geoJsonFile: { type: "string" },
  name: { type: "string" },
  description: { type: "string" },
  dataSourceCredit: { type: "string" },

  // Geometry / projection
  projection: { type: "string" },
  metersPerUnit: { type: "number" },
  bboxClip: { type: "object" },
  meshClipBounds: { type: "object" },
  excludeIds: { type: "array" },
  minPolygonAreaUnits: { type: "number" },
  simplifyToleranceMeters: { type: "number" },
  expandM: { type: "number" },
  multiPolygonStrategy: { type: "string" },

  // Region/tiling
  tilesPerRegion: { type: "number" },
  provinceSizing: { type: "object" },
  targetStateAreaKm2: { type: "number" },
  regionNameField: { type: "string" },
  regionIdField: { type: "string" },
  countryCodeField: { type: "string" },
  dissolveSmallRegions: { type: "object" },
  admin0Countries: { type: "object" },
  fillMissingCountries: { type: "object" },

  // Terrain
  defaultTerrainType: { type: "string" },
  terrainRules: { type: "array" },
  // terrainClassification is intentionally untyped here -- valid values are `false` (a
  // boolean, to opt out) OR an object (to opt in / configure), checked specially below.

  // Sea
  seaData: { type: "object" },

  // Borders
  borderWidth: { type: "number" },
  provinceBorderWidth: { type: "number" },
  provinceBorderColor: { type: "array" },
  maxBorderEdgeLengthUnits: { type: "number" },

  // DEM elevation
  demElevation: { type: "object" },

  // City VP / capitals
  cityVp: { type: "object" },

  // Output paths
  assetsDir: { type: "string" },
  attributionsFile: { type: "string" },
  assetPathPrefix: { type: "string" },
  tilesDirName: { type: "string" },
  bordersDirName: { type: "string" },
  provinceBordersDirName: { type: "string" },
  unmappedLandDirName: { type: "string" },
};

function typeOf(v) {
  if (Array.isArray(v)) return "array";
  if (v === null) return "null";
  return typeof v;
}

// Returns an array of human-readable error strings (empty = valid). Does not throw or exit --
// the caller (build_geo_tiles.js) decides how to report/exit, matching this project's existing
// early-validation style (outputDataFile/outputDataVar checks right after JSON.parse).
function validateConfig(config) {
  const errors = [];

  if (typeOf(config) !== "object") {
    return ["Config error: scenario file must contain a single JSON object."];
  }

  for (const [key, spec] of Object.entries(FIELD_SCHEMA)) {
    const present = Object.prototype.hasOwnProperty.call(config, key);
    if (!present) {
      if (spec.required) errors.push(`Config error: '${key}' is required.`);
      continue;
    }
    const actual = typeOf(config[key]);
    if (actual !== spec.type) {
      errors.push(`Config error: '${key}' must be a ${spec.type}, got ${actual}.`);
    }
  }

  // outputDataVar must be a valid JS identifier (build_geo_tiles.js emits `var <outputDataVar> = ...`).
  if (typeof config.outputDataVar === "string" && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(config.outputDataVar)) {
    errors.push(`Config error: 'outputDataVar' must be a valid JavaScript identifier, got "${config.outputDataVar}".`);
  }

  // Exactly one of geoJsonUrl/geoJsonFile is expected -- fetchGeoJson() silently does nothing
  // useful if both are absent, and if both are present only geoJsonUrl is ever consulted (a
  // silently-ignored geoJsonFile is a real, easy-to-make authoring mistake worth flagging).
  if (!config.geoJsonUrl && !config.geoJsonFile) {
    errors.push("Config error: one of 'geoJsonUrl' or 'geoJsonFile' is required.");
  } else if (config.geoJsonUrl && config.geoJsonFile) {
    errors.push("Config error: both 'geoJsonUrl' and 'geoJsonFile' are set -- only 'geoJsonUrl' is used; remove whichever one is stale.");
  }

  // terrainClassification: false (opt out) or an object (opt in/configure) -- anything else
  // (a string, a number, true) is almost certainly a mistake, not a real intended value.
  if (Object.prototype.hasOwnProperty.call(config, "terrainClassification")) {
    const t = typeOf(config.terrainClassification);
    if (t !== "object" && t !== "boolean") {
      errors.push(`Config error: 'terrainClassification' must be an object (to configure/opt in) or 'false' (to opt out), got ${t}.`);
    } else if (t === "boolean" && config.terrainClassification !== false) {
      errors.push(`Config error: 'terrainClassification: true' is not meaningful -- omit the field (or use an object) to opt in, 'false' to opt out.`);
    }
  }

  // outputFormat: "js" (default), "json", or "both" -- anything else is a typo, not a real value.
  if (Object.prototype.hasOwnProperty.call(config, "outputFormat")) {
    if (!["js", "json", "both"].includes(config.outputFormat)) {
      errors.push(`Config error: 'outputFormat' must be "js", "json", or "both", got ${JSON.stringify(config.outputFormat)}.`);
    }
  }

  // Unrecognized top-level keys: the single most common scenario-authoring mistake (a typo'd
  // field name silently does nothing, since build_geo_tiles.js only ever reads config.<name>
  // for names it already knows about -- there is no other way a scenario author would notice).
  const known = new Set(Object.keys(FIELD_SCHEMA).concat(["terrainClassification", "outputFormat"]));
  for (const key of Object.keys(config)) {
    if (!known.has(key)) {
      errors.push(`Config error: unrecognized field '${key}' -- likely a typo (no pipeline stage reads this key). ` +
        `If this is intentional custom data, this checklist doesn't yet know about it -- see lib/config-validate.js.`);
    }
  }

  return errors;
}

module.exports = { validateConfig, FIELD_SCHEMA };
