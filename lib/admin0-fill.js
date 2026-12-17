// lib/admin0-fill.js — fetches whole-country admin-0 polygons, by ISO code, from Natural
// Earth's admin-0 (countries) dataset. Two callers share this:
//
//   1. fetchAdmin0FillFeatures (fillMissingCountries config): countries Natural Earth's admin-1
//      (states/provinces) dataset has no feature for at all (Monaco, Liechtenstein, San Marino,
//      Vatican in europe_ne_admin1.json — confirmed live: that dataset intentionally excludes
//      countries with no sub-national divisions). The caller routes these into
//      excludedLandParts (the flat unmapped-land-fill path), not into tiled regions.
//   2. build_geo_tiles.js's admin0Countries source-selection step: countries whose dissolve tier resolves to
//      `singleton` (whole country = one state) get their admin-1 features replaced with the
//      matched admin-0 whole-country feature here instead — a singleton-tier country was always
//      going to discard its admin-1 internal division boundaries anyway (they'd just get
//      unioned away, see lib/region-union.js), so sourcing the authoritative whole-country
//      outline directly skips that work and avoids union-seam artifacts. These DO become real
//      tiled regions/countries, unlike case 1 above.

"use strict";

// Natural Earth's admin-0 countries dataset carries ISO_A2 for most countries, but some
// disputed/no-sovereign-code entities use a "-99"/"-1" placeholder there instead — verify live
// which of these four actually needs the name-based fallback rather than assuming Vatican is the
// only one.
const NAME_HINTS = { MC: "monaco", LI: "liechtenstein", SM: "san marino", VA: "vatican" };

// Shared fetch+match core: given the admin-0 GeoJSON url and a list of wanted ISO A2 codes,
// returns the matched raw GeoJSON features (ISO_A2 match first, name-hint fallback for known
// placeholder-coded entities). Logs anything it couldn't resolve rather than silently dropping it.
async function fetchAdmin0CountriesByIso(url, isoCodes) {
  const wanted = new Set((isoCodes || []).map(cc => String(cc).toUpperCase()));
  if (!wanted.size) return [];

  console.log("Fetching admin-0 countries from", url, "for", [...wanted].join(","));
  const res = await fetch(url);
  if (!res.ok) throw new Error("HTTP " + res.status + " fetching admin-0 countries");
  const geojson = await res.json();
  const features = geojson.features || [];

  const matched = [];
  const foundCodes = new Set();
  for (const f of features) {
    const props = f.properties || {};
    const iso2 = String(props.ISO_A2 || props.iso_a2 || "").toUpperCase();
    if (wanted.has(iso2) && !foundCodes.has(iso2)) {
      matched.push(f);
      foundCodes.add(iso2);
    }
  }

  // Name-based fallback for any wanted code not resolved via ISO_A2 above.
  const missingByIso = [...wanted].filter(cc => !foundCodes.has(cc));
  if (missingByIso.length) {
    for (const f of features) {
      const props = f.properties || {};
      const name = String(props.NAME || props.ADMIN || props.name || "").toLowerCase();
      for (const cc of missingByIso) {
        if (foundCodes.has(cc)) continue;
        const hint = NAME_HINTS[cc];
        if (hint && name.includes(hint)) {
          matched.push(f);
          foundCodes.add(cc);
        }
      }
    }
  }

  const stillMissing = [...wanted].filter(cc => !foundCodes.has(cc));
  if (stillMissing.length) {
    console.warn(`admin0: could not find admin-0 features for ${stillMissing.join(",")}`);
  }

  return matched;
}

async function fetchAdmin0FillFeatures(config) {
  const fillCfg = config.fillMissingCountries;
  if (!fillCfg || !fillCfg.url || !fillCfg.isoCodes || !fillCfg.isoCodes.length) return [];

  const matched = await fetchAdmin0CountriesByIso(fillCfg.url, fillCfg.isoCodes);
  console.log(`fillMissingCountries: matched ${matched.length}/${fillCfg.isoCodes.length} requested countries`);

  return matched;
}

module.exports = { fetchAdmin0FillFeatures, fetchAdmin0CountriesByIso };
