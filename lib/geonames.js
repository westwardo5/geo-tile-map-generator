// lib/geonames.js — per-country GeoNames populated-place ingest (CC BY 4.0, download.geonames.org).
//
// Used only for algorithmic decisions this pipeline makes at build time (Stage 0's region
// naming; Stage 1a's province anchor seeding + VP assignment) -- NOT for whatever's shown to
// the player at the region tier, which stays sourced from Natural Earth's populated-places
// layer (curated for "what deserves a map label", a different and much sparser dataset).
// GeoNames targets population-based completeness instead, confirmed live this covers real
// settlements NE misses entirely in several countries (e.g. Kosovo's own capital has zero NE
// match).
//
// No new npm dependency: GeoNames' per-country dump is a plain zip containing one tab-separated
// file; Node's zlib doesn't unzip a PK-format archive directly, so this reads the raw zip's
// central-directory/local-file-header structure itself (a GeoNames per-country dump is always a
// single stored-or-deflated entry, no need for a general-purpose zip library for this one shape).

"use strict";

const zlib = require("zlib");

const GEONAMES_DUMP_BASE = "https://download.geonames.org/export/dump/";

// Minimal ZIP reader for the GeoNames per-country dump shape: a handful of entries (the data
// .txt file + a readme.txt), written with the general-purpose "streaming" bit set (sizes live in
// a trailing data descriptor, NOT the local file header -- confirmed live against a real GeoNames
// dump, local-header compressed/uncompressed size read as 0). Local file headers alone are
// unreliable here, so this reads the END OF CENTRAL DIRECTORY record instead, which always
// carries accurate sizes/offsets regardless of the streaming flag -- the standard robust way to
// parse a ZIP. Returns the decompressed bytes of the first non-readme .txt entry (the actual
// per-country data file, e.g. "ME.txt"). Throws on anything unexpected rather than silently
// returning wrong data -- a build-time data-ingest failure should be loud, not degrade.
function findEndOfCentralDirectory(buf) {
  const EOCD_SIG = 0x06054b50;
  // EOCD is the fixed 22-byte record plus an optional comment (max 65535 bytes) at the very end.
  const searchStart = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  throw new Error("Not a valid ZIP (End Of Central Directory record not found)");
}

function extractFirstZipEntry(buf) {
  const eocdOffset = findEndOfCentralDirectory(buf);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  let offset = centralDirOffset;
  const candidates = [];
  for (let i = 0; i < entryCount; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`Malformed ZIP central directory entry at offset ${offset}`);
    }
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize    = buf.readUInt32LE(offset + 20);
    const nameLen    = buf.readUInt16LE(offset + 28);
    const extraLen   = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString("utf8", offset + 46, offset + 46 + nameLen);
    candidates.push({ name, compressionMethod, compressedSize, localHeaderOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }

  const dataEntry = candidates.find(c => /\.txt$/i.test(c.name) && !/readme/i.test(c.name));
  if (!dataEntry) throw new Error(`No data .txt entry found in ZIP (entries: ${candidates.map(c => c.name).join(", ")})`);

  // Local file header at localHeaderOffset still needs reading (its filename/extra-field
  // lengths can legitimately differ from the central directory's) to find the real data start --
  // only its size fields are untrustworthy under the streaming flag, not its layout.
  const lh = dataEntry.localHeaderOffset;
  if (buf.readUInt32LE(lh) !== 0x04034b50) throw new Error(`Malformed ZIP local file header at offset ${lh}`);
  const lhNameLen  = buf.readUInt16LE(lh + 26);
  const lhExtraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + lhNameLen + lhExtraLen;
  const compressed = buf.subarray(dataStart, dataStart + dataEntry.compressedSize);

  if (dataEntry.compressionMethod === 0) return compressed; // stored, no compression
  if (dataEntry.compressionMethod === 8) return zlib.inflateRawSync(compressed); // deflate
  throw new Error(`Unsupported ZIP compression method ${dataEntry.compressionMethod}`);
}

// GeoNames tab-separated columns (fixed order, documented at geonames.org/export/):
// 0 geonameid, 1 name, 2 asciiname, 3 alternatenames, 4 latitude, 5 longitude,
// 6 feature class, 7 feature code, 8 country code, 9 cc2, 10 admin1, 11 admin2,
// 12 admin3, 13 admin4, 14 population, 15 elevation, 16 dem, 17 timezone, 18 modification date.
// Only feature class "P" (populated place) rows are kept -- the other classes (mountains,
// rivers, etc.) are irrelevant to naming/anchor decisions.
function parseGeonamesTsv(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const c = line.split("\t");
    if (c[6] !== "P") continue;
    rows.push({
      name: c[1],
      lat: parseFloat(c[4]),
      lon: parseFloat(c[5]),
      featureCode: c[7],
      population: parseInt(c[14], 10) || 0,
    });
  }
  return rows;
}

// Fetches + parses a single country's GeoNames populated-place dump. isoCc: 2-letter ISO code
// (case-insensitive). Always live (no caching) -- matches every other data source in this
// pipeline; revisit if build-to-build reproducibility becomes a real friction point.
async function fetchGeonamesCountry(isoCc) {
  const cc = String(isoCc).toUpperCase();
  const url = GEONAMES_DUMP_BASE + cc + ".zip";
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GeoNames fetch failed for ${cc}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const tsvBuf = extractFirstZipEntry(buf);
  return parseGeonamesTsv(tsvBuf.toString("utf8"));
}

module.exports = { fetchGeonamesCountry, parseGeonamesTsv, extractFirstZipEntry };
