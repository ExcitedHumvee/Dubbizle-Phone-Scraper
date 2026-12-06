/**
 * Reclaim free space in the SQLite database.
 *
 *   node Scraper/reclaim-db-space.js
 *
 * Runs `reclaim-db-space.sql` (a single `VACUUM`) through the Prisma Client.
 *
 * Why the client and not the CLI: `npx prisma db execute` fails on Prisma 5.15
 * with "unable to open database file" before the statement ever runs, while the
 * same VACUUM succeeds through `@prisma/client`. Since the pipeline chains this
 * as its last step, a CLI failure would surface as a non-zero exit *after* a
 * fully successful import.
 *
 * VACUUM is skipped (with a note) when the freelist is already empty, because
 * rewriting a 19 MB database to reclaim nothing is pure cost.
 */

require('dotenv').config();
// Must come before @prisma/client (see engine-env.js).
require('./engine-env');
const fs = require('fs/promises');
const path = require('path');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const sqlFile = path.join(__dirname, '..', 'reclaim-db-space.sql');

/**
 * Strip `--` line comments and split on semicolons.
 *
 * Comment handling is deliberately strict: any line whose first non-space
 * characters are dashes is dropped whole. A loose `replace(/--.*$/)` is not
 * enough, because the file comments each line with `--` twice, so one pass
 * leaves a bare `--` that then eats the following line.
 */
function statementsOf(sql) {
  return sql
    .split(/\r?\n/)
    .filter((line) => !/^\s*--/.test(line))
    .join('\n')
    .split(';')
    .map((s) => s.replace(/--.*$/gm, '').trim())
    .filter(Boolean);
}

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

async function main() {
  const sql = await fs.readFile(sqlFile, 'utf-8');
  const statements = statementsOf(sql);

  // SQLite pragmas come back as BigInt through $queryRawUnsafe, and mixing
  // BigInt with Number throws - convert once, at the edge.
  const [free] = await prisma.$queryRawUnsafe('PRAGMA freelist_count');
  const freePages = Number(free.freelist_count);
  const [before] = await prisma.$queryRawUnsafe('PRAGMA page_count');
  const [pageSize] = await prisma.$queryRawUnsafe('PRAGMA page_size');
  const bytesPerPage = Number(pageSize.page_size);
  const sizeBefore = Number(before.page_count) * bytesPerPage;

  console.log(`reclaim: ${statements.length} statement(s) from ${path.basename(sqlFile)}`);
  console.log(`  database size  : ${mb(sizeBefore)}`);
  console.log(`  free pages     : ${freePages} (${mb(freePages * bytesPerPage)} reclaimable)`);

  let ran = 0;
  for (const statement of statements) {
    const label = statement.split(/\s+/)[0].toUpperCase();
    if (label === 'VACUUM' && freePages === 0) {
      console.log('  VACUUM         : skipped - freelist is empty, nothing to reclaim');
      continue;
    }
    const started = Date.now();
    await prisma.$executeRawUnsafe(statement);
    ran++;
    console.log(`  ${label.padEnd(15)}: done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }

  if (ran) {
    const [after] = await prisma.$queryRawUnsafe('PRAGMA page_count');
    const sizeAfter = Number(after.page_count) * bytesPerPage;
    console.log(`  database size  : ${mb(sizeAfter)} (was ${mb(sizeBefore)})`);
  }
  console.log(`reclaim: ${ran ? `${ran} statement(s) applied` : 'nothing to do'}`);
}

main()
  .catch((error) => {
    console.error('reclaim failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
