/**
 * Point Prisma at the project-local engines when the global cache is unusable.
 *
 * Must be required BEFORE `@prisma/client`, because the client resolves its
 * native engine at require time. `require('./engine-env')` as the first line of
 * any script that touches the database.
 *
 * Background: on some machines `prisma generate` fails with
 *
 *   EPERM: operation not permitted, utime '~/.cache/prisma/.../libquery-engine'
 *
 * because the cache was populated by an earlier install and its permissions no
 * longer match the user. `scripts/setup-engines.js` copies the engines into
 * `.engines/`; this module makes every entry point actually use them. Both are
 * no-ops when the environment is healthy, so nothing here changes behaviour for
 * a normal checkout.
 */

const fs = require('fs');
const path = require('path');

const enginesDir = path.join(__dirname, '..', '.engines');

function useIfPresent(envVar, fileName) {
  if (process.env[envVar]) return false;
  const file = path.join(enginesDir, fileName);
  if (!fs.existsSync(file)) return false;
  process.env[envVar] = file;
  return true;
}

useIfPresent('PRISMA_QUERY_ENGINE_LIBRARY', 'libquery-engine');
useIfPresent('PRISMA_SCHEMA_ENGINE_BINARY', 'schema-engine');

module.exports = { enginesDir };
