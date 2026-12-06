/**
 * Recompute every derived column from the stored raw columns.
 *
 *   node Scraper/backfill-derived.js          # report what would change
 *   node Scraper/backfill-derived.js --apply  # write the changes
 *
 * Why this exists
 * ---------------
 * Columns such as `deviceGroup`, `modelFamily`, `exclusionReason` and
 * `storageGb` are computed at scrape time (Scraper/phone-intel.js). When a
 * derivation rule is fixed - as happened with `deviceGroup`, where a substring
 * match put all 1,990 tablets into `mobile-phones` - the rows already in the
 * database keep the old, wrong value, and re-scraping only fixes listings that
 * are still live.
 *
 * Rather than require a re-scrape (which can take 90s and depends on the site
 * still listing everything), this replays the current rules over the raw fields
 * that ARE stored - category path, condition, age, title, model, storage - so
 * the table converges on the current definitions. It never touches fields that
 * only exist in a scrape (prices, seller, timestamps).
 */

require('dotenv').config();
// Must come before @prisma/client (see engine-env.js).
require('./engine-env');
const { PrismaClient } = require('@prisma/client');
const intel = require('./phone-intel');

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');

/** The derived columns this script owns, and how to recompute each one. */
function recompute(row) {
  const derived = intel.derive({
    model: row.model,
    title: row.title,
    brand: row.brand,
    categoryPath: row.categoryPath,
    condition: row.condition,
    age: row.age,
    storageCapacity: row.storageCapacity,
  });

  // `model` itself is re-normalised (it is derived from the site's value), but
  // `brand` is kept as stored unless it was never filled: a scrape-time value is
  // authoritative for non-Apple brands the category tree cannot name.
  return {
    model: derived.model,
    modelFamily: derived.modelFamily,
    modelTier: derived.modelTier,
    modelNumber: derived.modelNumber,
    isIphone: derived.isIphone,
    isOtherModel: derived.isOtherModel,
    deviceGroup: derived.deviceGroup,
    storageGb: derived.storageGb,
    exclusionReason: derived.exclusionReason,
    cycleCount: derived.cycleCount,
    cycleCountSource: derived.cycleCountSource,
    titleBatteryPct: derived.titleBatteryPct,
  };
}

async function main() {
  const rows = await prisma.phone.findMany();
  console.log(`Loaded ${rows.length} listings.`);

  const changes = [];
  const fieldCounts = {};

  for (const row of rows) {
    const next = recompute(row);
    const patch = {};
    for (const [key, value] of Object.entries(next)) {
      const current = row[key];
      // Compare by value; Prisma returns plain scalars for these columns.
      if (current !== value && !(current === null && value === null)) {
        patch[key] = value;
        fieldCounts[key] = (fieldCounts[key] || 0) + 1;
      }
    }
    if (Object.keys(patch).length) changes.push({ listingId: row.listingId, patch });
  }

  console.log(`\n${changes.length} listing(s) would change:`);
  for (const [key, n] of Object.entries(fieldCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${key.padEnd(20)} ${n}`);
  }

  if (!changes.length) {
    console.log('Nothing to do - every derived column already matches the current rules.');
    return;
  }

  if (!apply) {
    console.log('\n--dry-run: nothing written. Re-run with --apply to update.');
    return;
  }

  // Group by the exact patch so identical changes share one statement; a
  // backfill like this typically touches only a handful of distinct shapes.
  const groups = new Map();
  for (const { listingId, patch } of changes) {
    const key = JSON.stringify(patch);
    if (!groups.has(key)) groups.set(key, { data: patch, ids: [] });
    groups.get(key).ids.push(listingId);
  }

  let statements = 0;
  for (const { data, ids } of groups.values()) {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      await prisma.phone.updateMany({ where: { listingId: { in: chunk } }, data });
      statements++;
    }
  }
  console.log(`\nApplied ${changes.length} update(s) in ${statements} statement(s).`);
}

main()
  .catch((err) => {
    console.error('backfill failed:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
