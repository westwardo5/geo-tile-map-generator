// lib/attributions.js — ATTRIBUTIONS.md dataset-credit update.
// Only adds the dataset-level source credit (one line per scenario config),
// not per-tile entries. CC0 local-user assets need no per-file attribution.

"use strict";

const fs = require("fs");

function updateAttributions(attrFile, dataSourceCredit, scenarioName) {
  if (!fs.existsSync(attrFile)) return;
  if (!dataSourceCredit) return; // no credit configured, skip

  let text = fs.readFileSync(attrFile, "utf8");
  // Skip if this exact credit line already exists (idempotent re-runs)
  if (text.includes(dataSourceCredit)) {
    console.log("ATTRIBUTIONS.md already has source credit for", scenarioName);
    return;
  }
  // Append under the Geo Pipeline Data Sources section
  const section = "# Geo Pipeline Data Sources";
  if (text.includes(section)) {
    text = text.trimEnd() + "\n- " + dataSourceCredit + "\n";
  } else {
    text = text.trimEnd() + "\n\n# Geo Pipeline Data Sources\n\n- " + dataSourceCredit + "\n";
  }
  fs.writeFileSync(attrFile, text);
  console.log("ATTRIBUTIONS.md: added source credit for", scenarioName);
}

module.exports = { updateAttributions };
