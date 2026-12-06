/**
 * Import every JSON file in Scraper/unprocessed/ into SQLite, then move the
 * files to Scraper/processed/.
 *
 *   node Scraper/save-to-db.js
 *
 * Same import semantics as the car scraper (this pipeline is a port of it, and
 * the behaviour below was verified there against a differential harness):
 *   - a file's timestamp comes from its name (`<ISO>-<count>.json`)
 *   - a row is skipped when the file timestamp is not newer than `last_updated`
 *   - only non-null incoming values are written; nulls never clobber real data
 *   - `last_updated` advances ONLY when a row's content actually changed, so it
 *     keeps meaning "when this listing's data last changed"
 *   - a PhoneHistory row is recorded when the price changes, and on insert
 *   - repeated listings inside ONE file collapse to a single row (first
 *     occurrence wins; later ones may only fill null gaps)
 *   - files are only moved to processed/ after their rows are committed
 *
 * Performance: rows are loaded with one findMany into a Map, inserts are
 * batched with createMany, and updates are grouped by their resulting change-set
 * so a whole scrape run usually costs a handful of statements instead of two per
 * row.
 *
 * The importer is defensive on purpose: a scraped record may carry keys that are
 * not schema columns (ignored) or `1`/`0` for booleans (accepted).
 */

require('dotenv').config();
// Must come before @prisma/client (see engine-env.js).
require('./engine-env');
const { PrismaClient } = require('@prisma/client');
const fs = require('fs/promises');
const path = require('path');

const prisma = new PrismaClient();

const unprocessedDir = path.join(__dirname, 'unprocessed');
const processedDir = path.join(__dirname, 'processed');

const INSERT_CHUNK = 500;
const UPDATE_CHUNK = 500;
const LOOKUP_CHUNK = 4000;

/**
 * The exact columns `Phone` has, in payload order.
 *
 * Deliberately an explicit list rather than a spread of the incoming object: a
 * scraped record carrying an unknown key would make Prisma throw
 * "Unknown argument" halfway through an import.
 */
const PHONE_FIELDS = [
  // identity
  'detailPageUrl', 'title', 'brand', 'model', 'modelFamily', 'modelTier',
  'modelNumber', 'isIphone', 'isOtherModel',
  // commercial
  'price', 'isNegotiable', 'priceType', 'isPremium', 'isPromoted',
  // condition
  'condition', 'age', 'batteryHealth', 'batteryHealthPct', 'cycleCount',
  'cycleCountSource', 'exclusionReason', 'titleBatteryPct', 'warranty', 'damages',
  'carrierLock', 'version',
  // hardware
  'storageCapacity', 'storageGb', 'ram', 'color', 'screenSize', 'formFactor',
  'cameraResolution', 'batteryCapacity', 'accompaniments',
  // seller & place
  'sellerType', 'isVerifiedUser', 'isVerifiedBusiness', 'location',
  'neighbourhood', 'emirate', 'categoryPath', 'deviceGroup',
  // media & timestamps
  'thumbnailUrl', 'photosCount', 'createdAt', 'added',
];

const INT_FIELDS = new Set([
  'modelNumber', 'price', 'priceType', 'batteryHealthPct', 'cycleCount',
  'titleBatteryPct', 'storageGb', 'photosCount',
]);
const BOOL_FIELDS = new Set([
  'isIphone', 'isOtherModel', 'isNegotiable', 'isPremium', 'isPromoted',
  'isVerifiedUser', 'isVerifiedBusiness',
]);
const DATE_FIELDS = new Set(['createdAt', 'added']);

/**
 * Parse `<ISO timestamp>-<count>.json` into the scrape timestamp.
 * e.g. `2026-12-05T21-29-05-24829.json` -> 2026-12-05T21:29:05.248Z
 *
 * This matters: `last_updated` is the file's timestamp, not "now", so a restored
 * archive keeps its real chronology and re-imports stay idempotent.
 */
function fileTimestampFromName(file) {
  const name = file.split('.')[0];
  const parts = name.split('T');
  if (parts.length < 2) return null;
  const timeParts = parts[1].split('-');
  if (timeParts.length < 4) return null;
  const isoStr = `${parts[0]}T${timeParts.slice(0, 3).join(':')}.${timeParts[3]}Z`;
  const d = new Date(isoStr);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toIntOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  const n = parseInt(value, 10);
  return Number.isNaN(n) ? null : n;
}

/**
 * Compare a stored value with an incoming one by value, not by reference.
 *
 * This matters for the DateTime columns: Prisma returns `Date` objects, and
 * `incomingDate !== storedDate` is ALWAYS true for two distinct Date instances
 * holding the same instant. Comparing with `!==` made every re-import look like
 * a change, so every row was rewritten on every run.
 */
function valuesEqual(a, b) {
  if (a === b) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof Date || b instanceof Date) {
    const at = a instanceof Date ? a.getTime() : new Date(a).getTime();
    const bt = b instanceof Date ? b.getTime() : new Date(b).getTime();
    return Number.isFinite(at) && at === bt;
  }
  return false;
}

/** Build the exact Prisma payload for one scraped record. */
function toPhonePayload(record, fileTimestamp) {
  const payload = { listingId: record.listingId };

  for (const field of PHONE_FIELDS) {
    const value = record[field];
    if (DATE_FIELDS.has(field)) {
      payload[field] = value ? new Date(value) : null;
      if (payload[field] && Number.isNaN(payload[field].getTime())) payload[field] = null;
    } else if (INT_FIELDS.has(field)) {
      payload[field] = toIntOrNull(value);
    } else if (BOOL_FIELDS.has(field)) {
      payload[field] = value === undefined || value === null ? null : Boolean(value);
    } else {
      payload[field] = value === undefined || value === null || value === ''
        ? null
        : (typeof value === 'string' ? value : String(value));
    }
  }

  payload.last_updated = fileTimestamp;
  return payload;
}

/** Fields compared when deciding whether an existing row changed. */
const COMPARE_FIELDS = Object.keys(toPhonePayload({ listingId: 'x' }, new Date(0)))
  .filter((k) => k !== 'listingId' && k !== 'last_updated');

/**
 * Collapse duplicate listings inside one file and sort every record into an
 * insert / update / skip bucket.
 *
 * Duplicates MUST be collapsed before writing: both paths key on `listingId`, so
 * two inserts of one id fail the whole createMany chunk with P2002, and an
 * insert followed by an update would touch a row the same batch is still
 * creating.
 */
function planFile(records, fileTimestamp, existingById) {
  const inserts = [];
  const newHistory = [];
  const updates = new Map();          // JSON key -> { data, ids }
  const payloadByListing = new Map(); // listingId -> payload queued in `inserts`
  const historyByListing = new Map();
  const seenThisFile = new Map();     // listingId -> bucket it occupies
  let skippedRecords = 0;
  let inFileDuplicates = 0;

  function addHistory(listingId, price) {
    const row = { listingId, price, changed_at: fileTimestamp };
    const prevRow = historyByListing.get(listingId);
    if (prevRow) Object.assign(prevRow, row);
    else { newHistory.push(row); historyByListing.set(listingId, row); }
  }

  function mergeIntoExisting(bucket, payload) {
    if (bucket === 'insert') {
      const row = payloadByListing.get(payload.listingId);
      if (!row) return;
      const beforePrice = row.price;
      for (const key of COMPARE_FIELDS) {
        const incoming = payload[key];
        if (incoming === null || incoming === undefined) continue;
        const current = row[key];
        // FILL ONLY: first occurrence wins.
        if (current === null || current === undefined) row[key] = incoming;
      }
      if (beforePrice !== row.price) addHistory(row.listingId, row.price);
      return;
    }

    const prev = existingById.get(payload.listingId);
    if (!prev) return;
    const data = {};
    for (const key of COMPARE_FIELDS) {
      const incoming = payload[key];
      if (incoming === null || incoming === undefined) continue;
      const current = prev[key];
      if (current === null || current === undefined || !valuesEqual(incoming, current)) data[key] = incoming;
    }
    if (!Object.keys(data).length) return;

    data.last_updated = fileTimestamp;
    const price = data.price !== undefined ? data.price : prev.price;
    if (data.price !== undefined) addHistory(payload.listingId, price);

    // A gap-filling duplicate can land on a different change-set than the first
    // occurrence, so move the id instead of listing it twice.
    for (const group of updates.values()) {
      const at = group.ids.indexOf(payload.listingId);
      if (at !== -1) { group.ids.splice(at, 1); break; }
    }
    const key = JSON.stringify(data);
    let group = updates.get(key);
    if (!group) { group = { data, ids: [] }; updates.set(key, group); }
    group.ids.push(payload.listingId);
  }

  for (const record of records) {
    if (!record || !record.listingId) { skippedRecords++; continue; }
    const listingId = record.listingId;

    if (seenThisFile.has(listingId)) {
      inFileDuplicates++;
      mergeIntoExisting(seenThisFile.get(listingId), toPhonePayload(record, fileTimestamp));
      continue;
    }

    const payload = toPhonePayload(record, fileTimestamp);
    const prev = existingById.get(listingId);

    if (!prev) {
      seenThisFile.set(listingId, 'insert');
      inserts.push(payload);
      payloadByListing.set(listingId, payload);
      addHistory(listingId, payload.price);
      continue;
    }

    if (fileTimestamp <= prev.last_updated) {
      seenThisFile.set(listingId, 'skipped');
      continue;
    }

    const data = {};
    let hasChanges = false;
    for (const key of COMPARE_FIELDS) {
      const incoming = payload[key];
      if (incoming === null || incoming === undefined) continue;
      const current = prev[key];
      if (current === null || current === undefined || !valuesEqual(incoming, current)) {
        data[key] = incoming;
        hasChanges = true;
      }
    }

    // Content is identical to what is stored: leave the row completely alone.
    // `last_updated` must keep meaning "when this listing's data last changed".
    if (!hasChanges) {
      seenThisFile.set(listingId, 'unchanged');
      continue;
    }

    data.last_updated = fileTimestamp;
    if (data.price !== undefined && prev.price !== data.price) addHistory(listingId, data.price);

    const key = JSON.stringify(data);
    let group = updates.get(key);
    if (!group) { group = { data, ids: [] }; updates.set(key, group); }
    group.ids.push(listingId);
    seenThisFile.set(listingId, 'update');
  }

  let unchanged = 0;
  let skipped = skippedRecords;
  for (const bucket of seenThisFile.values()) {
    if (bucket === 'unchanged') unchanged++;
    else if (bucket === 'skipped') skipped++;
  }

  return { inserts, newHistory, updates, unchanged, skipped, inFileDuplicates };
}

async function flush(plan, counters) {
  const { inserts, newHistory, updates } = plan;

  // Only rows from chunks that actually committed are cached as existing, so a
  // mid-file failure cannot leave the in-memory view claiming a row exists.
  const committedIds = new Set();
  for (let i = 0; i < inserts.length; i += INSERT_CHUNK) {
    const chunk = inserts.slice(i, i + INSERT_CHUNK);
    await prisma.phone.createMany({ data: chunk });
    for (const row of chunk) committedIds.add(row.listingId);
  }
  counters.added += inserts.length;

  for (let i = 0; i < newHistory.length; i += INSERT_CHUNK) {
    await prisma.phoneHistory.createMany({ data: newHistory.slice(i, i + INSERT_CHUNK) });
  }

  if (!inserts.length && !newHistory.length && !updates.size) {
    return { statements: 0, committedIds };
  }

  let statements = 0;
  for (const { data, ids } of updates.values()) {
    if (!ids.length) continue;
    for (let i = 0; i < ids.length; i += UPDATE_CHUNK) {
      const chunk = ids.slice(i, i + UPDATE_CHUNK);
      await prisma.phone.updateMany({ where: { listingId: { in: chunk } }, data });
      counters.updated += chunk.length;
      statements++;
    }
  }
  return { statements, committedIds };
}

async function main() {
  const started = Date.now();
  await fs.mkdir(processedDir, { recursive: true });
  await fs.mkdir(unprocessedDir, { recursive: true });

  const allFiles = await fs.readdir(unprocessedDir);
  const files = allFiles
    .filter((file) => path.extname(file) === '.json')
    .sort((a, b) => (fileTimestampFromName(a)?.getTime() || 0) - (fileTimestampFromName(b)?.getTime() || 0));

  const existingCount = await prisma.phone.count();
  console.log(`Total listings in the database: ${existingCount}`);
  if (!files.length) {
    console.log('Nothing to process - unprocessed/ contains no .json files.');
    return;
  }
  console.log(`Found ${files.length} file(s) to process.`);

  // Read every queued file up front so we know exactly which rows we need.
  const queued = [];
  const wantedIds = new Set();
  let totalRecords = 0;
  for (const file of files) {
    const fileTimestamp = fileTimestampFromName(file);
    if (!fileTimestamp) {
      console.warn(`Skipping ${file}: could not parse a timestamp from the filename.`);
      continue;
    }
    const records = JSON.parse(await fs.readFile(path.join(unprocessedDir, file), 'utf-8'));
    queued.push({ file, fileTimestamp, records });
    totalRecords += records.length;
    for (const record of records) if (record && record.listingId) wantedIds.add(record.listingId);
  }
  if (!queued.length) {
    console.log('No processable files (all filenames lacked a timestamp).');
    return;
  }
  console.log(`Queued ${totalRecords} records across ${queued.length} file(s), ${wantedIds.size} distinct listings.`);

  console.log('Loading matching existing rows...');
  const tRead = Date.now();
  const existingById = new Map();
  const ids = [...wantedIds];
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
    const chunk = ids.slice(i, i + LOOKUP_CHUNK);
    const rows = await prisma.phone.findMany({ where: { listingId: { in: chunk } } });
    for (const row of rows) existingById.set(row.listingId, row);
  }
  console.log(`  loaded ${existingById.size} existing rows in ${((Date.now() - tRead) / 1000).toFixed(1)}s`);

  const counters = { added: 0, updated: 0 };
  const totalUnchanged = { value: 0 };
  const totalSkipped = { value: 0 };
  const totalDuplicates = { value: 0 };
  const completed = [];

  for (const { file, fileTimestamp, records } of queued) {
    console.log(`\nProcessing ${file}, found ${records.length} records.`);

    const before = { ...counters };
    const plan = planFile(records, fileTimestamp, existingById);
    const { statements, committedIds } = await flush(plan, counters);
    totalUnchanged.value += plan.unchanged;
    totalSkipped.value += plan.skipped;
    totalDuplicates.value += plan.inFileDuplicates;

    // Keep the in-memory view current so later (newer) files compare correctly.
    for (const row of plan.inserts) {
      if (committedIds.has(row.listingId)) existingById.set(row.listingId, row);
    }
    for (const { data, ids: groupIds } of plan.updates.values()) {
      for (const id of groupIds) {
        const prev = existingById.get(id);
        if (!prev) continue;
        existingById.set(id, { ...prev, ...data });
      }
    }

    completed.push(file);
    console.log(`Finished processing ${file}:`);
    console.log(`  - Added: ${counters.added - before.added} new listings`);
    console.log(`  - Updated: ${counters.updated - before.updated} existing listings`);
    console.log(`  - No changes: ${plan.unchanged} listings (already up to date)`);
    console.log(`  - Skipped: ${plan.skipped} listings (not newer than stored)`);
    if (plan.inFileDuplicates) {
      console.log(`  - Duplicate listings in this file: ${plan.inFileDuplicates} (merged)`);
    }
    console.log(`  - SQL statements used: ${statements}`);
  }

  // Move files across only after their rows are committed.
  for (const file of completed) {
    await fs.rename(path.join(unprocessedDir, file), path.join(processedDir, file));
  }

  const finalCount = await prisma.phone.count();
  console.log(`\n--- Summary ---`);
  console.log(`Files processed : ${completed.length}`);
  console.log(`Added           : ${counters.added}`);
  console.log(`Updated         : ${counters.updated}`);
  console.log(`No changes      : ${totalUnchanged.value}`);
  console.log(`Skipped         : ${totalSkipped.value} (older than stored data)`);
  console.log(`Merged repeats  : ${totalDuplicates.value} (same listing twice in one file)`);
  console.log(`Total in DB     : ${finalCount}`);
  console.log(`Duration        : ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main()
  .catch((error) => {
    console.error('An error occurred:', error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
