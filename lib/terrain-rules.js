// lib/terrain-rules.js — per-tile terrainType classification from scenario-configured rules.

"use strict";

// terrainRules/defaultTerrainType are passed explicitly (not read from a module-level config)
// so this stays a pure function of its inputs.
function applyTerrainRules(regionId, tileIndex, totalInRegion, regionProps, terrainRules, defaultTerrainType) {
  for (const rule of (terrainRules || [])) {
    if (rule.boroField) {
      const val = String(regionProps[rule.boroField] || "");
      if (rule.boroExact  && val !== rule.boroExact)          continue; // exact match
      if (rule.boroPrefix && !val.startsWith(rule.boroPrefix)) continue; // prefix match
    }
    if (rule.tileIndexOp === "first" && tileIndex !== 0) continue;
    if (rule.tileIndexOp === "last"  && tileIndex !== totalInRegion - 1) continue;
    return rule.terrainType;
  }
  return defaultTerrainType || "urban";
}

module.exports = { applyTerrainRules };
