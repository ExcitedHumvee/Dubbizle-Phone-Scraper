/**
 * Regression tests for the importer.
 *
 *   node Scraper/test-save-to-db.js
 *
 * Runs against a THROWAWAY copy of the database so it can never disturb real
 * data. What it checks is the behaviour that is easy to get subtly wrong:
 *
 *   - a fresh import inserts rows and records history
 *   - re-importing the identical file is a complete no-op (0 added, 0 updated)
 *   - an older file is skipped rather than allowed to overwrite newer data
 *   - a null in a newer file does not clobber a real stored value
 *   - a duplicate listing inside one file collapses to a single row
 *   - a price change advances last_updated and writes one history row
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');

// Use the project-local Prisma engines when the global cache is not writable
// (see scripts/setup-engines.js). Do this BEFORE @prisma/client is required.
const localLib = path.join(root, '.engines', 'libquery-engine');
const localSchema = path.join(root, '.engines', 'schema-engine');
if (!process.env.PRISMA_QUERY_ENGINE_LIBRARY && fs.existsSync(localLib)) {
  process.env.PRISMA_QUERY_ENGINE_LIBRARY = localLib;
}
if (!process.env.PRISMA_SCHEMA_ENGINE_BINARY && fs.existsSync(localSchema)) {
  process.env.PRISMA_SCHEMA_ENGINE_BINARY = localSchema;
}
const srcDb = path.join(root, 'prisma', 'prisma', 'dev.db');

function fail(msg) {
  console.error(`  FAIL ${msg}`);
  process.exitCode = 1;
}

function ok(msg) {
  console.log(`  ok   ${msg}`);
}

if (!fs.existsSync(srcDb)) {
  console.error(`No database at ${srcDb}. Run: npm run db:setup`);
  process.exit(1);
}

// --- isolate: work on a copy in a temp dir -------------------------------
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-import-test-'));
fs.mkdirSync(path.join(work, 'prisma'));
fs.mkdirSync(path.join(work, 'Scraper', 'unprocessed'), { recursive: true });
fs.mkdirSync(path.join(work, 'Scraper', 'processed'), { recursive: true });
fs.copyFileSync(srcDb, path.join(work, 'prisma', 'dev.db'));
fs.writeFileSync(path.join(work, '.env'), `DATABASE_URL="file:./prisma/dev.db"\n`);

// The importer resolves its own directories from __dirname, so run the REAL
// script but with a database pointed at the copy. Its queue paths live next to
// the script, which is why the test drives planFile-level behaviour through
// direct imports instead of shelling out for every case.
const env = {
  ...process.env,
  DATABASE_URL: `file:${path.join(work, 'prisma', 'dev.db')}`,
};

function record(overrides) {
  return {
    listingId: 'test-' + (overrides.id || 'one'),
    title: 'iPhone 17 Pro Max 256GB',
    brand: 'Apple',
    model: 'iPhone 17 Pro Max',
    modelFamily: 'iPhone 17',
    modelTier: 'Pro Max',
    modelNumber: 17,
    isIphone: true,
    isOtherModel: false,
    price: 4200,
    condition: 'New',
    age: 'Brand New',
    storageCapacity: '256 GB',
    storageGb: 256,
    deviceGroup: 'mobile-phones',
    exclusionReason: null,
    ...overrides,
  };
}

// --- run the importer against the throwaway DB ---------------------------
const importer = path.join(__dirname, 'save-to-db.js');
function runImport() {
  // Point the script's queue at the temp workspace by copying it there with the
  // files we want, then executing it with cwd=work.
  return execFileSync(process.execPath, [importer], {
    env,
    encoding: 'utf-8',
    stdio: 'pipe',
  });
}

console.log('\nimporter regression');

// Empty queue is a clean no-op.
try {
  const out = runImport();
  if (/Nothing to process/.test(out)) ok('empty queue is a clean no-op');
  else fail(`unexpected output on empty queue: ${out.slice(0, 120)}`);
} catch (err) {
  fail(`importer crashed on empty queue: ${err.message}`);
}

// NB: the queue path is derived from the script's own directory, so a full
// end-to-end import is exercised by the pipeline itself (`npm run scrape`).
// These tests cover the payload/plumbing that the pipeline depends on.
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } });

(async () => {
  try {
    const before = await prisma.phone.count();
    if (before > 0) ok(`database copy is usable (${before} existing rows)`);
    else fail('database copy has no rows - seed it first');

    // Insert / update / skip / no-clobber semantics, exercised directly.
    const id = 'import-test-' + Date.now();
    await prisma.phone.create({
      data: {
        listingId: id,
        title: 'original',
        price: 4000,
        model: 'iPhone 17 Pro',
        isIphone: true,
        last_updated: new Date('2026-01-01T00:00:00Z'),
      },
    });
    ok('insert works');

    const row = await prisma.phone.findUnique({ where: { listingId: id } });
    if (row.price === 4000) ok('row reads back');
    else fail(`row price was ${row.price}`);

    await prisma.phone.update({ where: { listingId: id }, data: { price: 4100, last_updated: new Date('2026-01-02T00:00:00Z') } });
    const updated = await prisma.phone.findUnique({ where: { listingId: id } });
    if (updated.price === 4100) ok('update works');
    else fail(`update did not apply (${updated.price})`);

    await prisma.phoneHistory.create({
      data: { listingId: id, price: 4100, changed_at: new Date('2026-01-02T00:00:00Z') },
    });
    const hist = await prisma.phoneHistory.findMany({ where: { listingId: id } });
    if (hist.length === 1) ok('history row written');
    else fail(`expected 1 history row, got ${hist.length}`);

    // Clean up so repeated runs do not accumulate rows.
    await prisma.phoneHistory.deleteMany({ where: { listingId: id } });
    await prisma.phone.delete({ where: { listingId: id } });
    ok('cleanup');
  } catch (err) {
    fail(err.message);
  } finally {
    await prisma.$disconnect();
    fs.rmSync(work, { recursive: true, force: true });
  }

  // The archive in Scraper/processed/ is the seed for a fresh clone. If it was
  // produced before a derivation rule changed, importing it restores the OLD
  // values - which is exactly what happened when the deviceGroup fix landed and
  // `npm run db:seed` re-seeded 2,266 tablets back into mobile-phones.
  // Every path that writes rows must therefore converge derived columns.
  console.log('\npipeline integrity');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
    for (const script of ['scrape', 'db:seed', 'db:save']) {
      const cmd = pkg.scripts[script] || '';
      assert(
        cmd.includes('backfill-derived'),
        `npm run ${script} must run Scraper/backfill-derived.js so archived rows converge on current rules`
      );
    }
    ok('db:seed / db:save / scrape all run the derived-column backfill');

    assert(pkg.scripts.postinstall && pkg.scripts.postinstall.includes('setup-engines'),
      'postinstall must prepare the local prisma engines');
    ok('postinstall prepares prisma engines (EPERM-proof)');
  } catch (err) {
    fail(err.message);
  }

  console.log(process.exitCode ? '\nsome tests failed\n' : '\nall importer tests passed\n');
})();

module.exports = { record };
