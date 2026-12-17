"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { validateConfig } = require("../lib/config-validate");

const MINIMAL_VALID = { outputDataFile: "x.js", outputDataVar: "WG_GEO", geoJsonUrl: "https://example.com/x.geojson" };

test("validateConfig: a minimal valid config passes with no errors", () => {
  assert.deepEqual(validateConfig(MINIMAL_VALID), []);
});

test("validateConfig: flags all three required-field violations on an empty config", () => {
  const errors = validateConfig({});
  assert.equal(errors.length, 3);
  assert.ok(errors.some(e => e.includes("outputDataFile")));
  assert.ok(errors.some(e => e.includes("outputDataVar")));
  assert.ok(errors.some(e => e.includes("geoJsonUrl") || e.includes("geoJsonFile")));
});

test("validateConfig: flags an unrecognized (likely typo'd) top-level key", () => {
  const errors = validateConfig({ ...MINIMAL_VALID, metersPerUnti: 200 });
  assert.ok(errors.some(e => e.includes("metersPerUnti") && e.includes("typo")));
});

test("validateConfig: flags a wrong-type known field", () => {
  const errors = validateConfig({ ...MINIMAL_VALID, metersPerUnit: "200" });
  assert.ok(errors.some(e => e.includes("metersPerUnit") && e.includes("number")));
});

test("validateConfig: flags an invalid outputDataVar (not a JS identifier)", () => {
  const errors = validateConfig({ ...MINIMAL_VALID, outputDataVar: "1bad" });
  assert.ok(errors.some(e => e.includes("outputDataVar") && e.includes("identifier")));
});

test("validateConfig: flags having both geoJsonUrl and geoJsonFile set", () => {
  const errors = validateConfig({ ...MINIMAL_VALID, geoJsonFile: "local.json" });
  assert.ok(errors.some(e => e.includes("geoJsonUrl") && e.includes("geoJsonFile")));
});

test("validateConfig: geoJsonFile alone (no geoJsonUrl) is valid", () => {
  const { geoJsonUrl, ...rest } = MINIMAL_VALID;
  const errors = validateConfig({ ...rest, geoJsonFile: "local.json" });
  assert.deepEqual(errors, []);
});

test("validateConfig: outputFormat accepts 'js', 'json', and 'both' with no errors", () => {
  for (const fmt of ["js", "json", "both"]) {
    assert.deepEqual(validateConfig({ ...MINIMAL_VALID, outputFormat: fmt }), [], `outputFormat: "${fmt}" should be valid`);
  }
});

test("validateConfig: outputFormat rejects an unrecognized value", () => {
  const errors = validateConfig({ ...MINIMAL_VALID, outputFormat: "JSON" });
  assert.ok(errors.some(e => e.includes("outputFormat")));
});

test("validateConfig: terrainClassification accepts false (opt out) with no errors", () => {
  assert.deepEqual(validateConfig({ ...MINIMAL_VALID, terrainClassification: false }), []);
});

test("validateConfig: terrainClassification accepts an object (opt in/configure) with no errors", () => {
  assert.deepEqual(validateConfig({ ...MINIMAL_VALID, terrainClassification: { gridSpacingUnits: 1 } }), []);
});

test("validateConfig: terrainClassification: true is rejected as not meaningful", () => {
  const errors = validateConfig({ ...MINIMAL_VALID, terrainClassification: true });
  assert.ok(errors.some(e => e.includes("terrainClassification") && e.includes("not meaningful")));
});

test("validateConfig: terrainClassification as a string is rejected", () => {
  const errors = validateConfig({ ...MINIMAL_VALID, terrainClassification: "yes" });
  assert.ok(errors.some(e => e.includes("terrainClassification")));
});

test("validateConfig: a non-object top-level value is rejected outright", () => {
  assert.deepEqual(validateConfig("not an object"), ["Config error: scenario file must contain a single JSON object."]);
  assert.deepEqual(validateConfig(null), ["Config error: scenario file must contain a single JSON object."]);
});

test("validateConfig: every real scenario file in scenarios/ passes with no errors", () => {
  const dir = path.join(__dirname, "..", "scenarios");
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const config = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    const errors = validateConfig(config);
    assert.deepEqual(errors, [], `${f} should pass validation, got: ${JSON.stringify(errors)}`);
  }
});
