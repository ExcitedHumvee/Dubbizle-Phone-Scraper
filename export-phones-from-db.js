/**
 * Export the whole `Phone` table to all-phones-from-db.json.
 *
 *   node export-phones-from-db.js
 *
 * The JSON is consumed by `update-index-html-with-new-phones.js`, which embeds it
 * gzip-compressed into index.html. There is deliberately no row cap: the
 * compressed payload for ~25k listings is a few megabytes, far inside GitHub
 * Pages' 100 MB file limit.
 *
 * Values are normalised for the browser: Dates become epoch milliseconds and
 * booleans become 1/0, matching what the car scraper's front end expects.
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config();
// Must come before @prisma/client (see engine-env.js).
require('./Scraper/engine-env');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

function normalizeValue(val) {
  if (val === null || val === undefined) return val;
  if (val instanceof Date) return val.getTime();
  if (Array.isArray(val)) return val.map(normalizeValue);
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = normalizeValue(v);
    return out;
  }
  return val;
}

async function main() {
  console.log('Fetching all listings from the database...');
  const phones = await prisma.phone.findMany({ orderBy: { last_updated: 'desc' } });

  const normalized = phones.map((p) => normalizeValue(p));
  const outPath = path.join(__dirname, 'all-phones-from-db.json');
  fs.writeFileSync(outPath, JSON.stringify({ Phone: normalized }), 'utf8');

  const mb = (fs.statSync(outPath).size / 1048576).toFixed(1);
  console.log(`Wrote ${normalized.length} listings to ${outPath} (${mb} MB)`);
}

main()
  .catch((err) => {
    console.error('Failed to export listings:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
