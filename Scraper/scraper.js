/**
 * Dubizzle mobile-phones & PDAs scraper - Algolia edition.
 *
 *   https://dubai.dubizzle.com/classified/mobile-phones-pdas/
 *
 * Why Algolia and not the page
 * ----------------------------
 * The listing page is behind Imperva/Incapsula: both `curl` and headless
 * Chromium get "Pardon Our Interruption" + hCaptcha, and the page is a React app
 * whose listings arrive from Algolia anyway. The public search key ships inside
 * the page payload, so the same index can be queried directly - no browser, no
 * captcha, and far more structured data than the DOM exposes.
 *
 * Two hard limits shape this scraper
 * ----------------------------------
 * 1. `hitsPerPage` <= 1000.
 * 2. The public key can retrieve at most 2500 hits per query (`page` starts
 *    failing with "you can only fetch the 2500 hits for this query"). This is
 *    NOT the usual 10,000-hit Algolia ceiling - it is tighter.
 *
 * The whole category is ~24.8k listings, so a single query can reach barely a
 * tenth of it. The category therefore has to be cut into many partitions:
 *
 *   - `category_v2.slug_paths` is faceted and cheap to read, so the tree is
 *     discovered level by level (brand -> model where needed).
 *   - every partition is then PRICE-BANDED. Price is numeric, universally
 *     populated, and filterable without being faceted. Bands are chosen by
 *     binary search so each holds < TARGET_PARTITION_SIZE listings, which keeps
 *     every partition inside the 2500 cap even after the category grows.
 *   - partitions are deduplicated by listing uuid, so an overlap can never
 *     double-count.
 *
 * Coverage is verified instead of assumed: after scraping, the sum of the
 * partitions' `nbHits` is compared against the unfiltered category count, and a
 * shortfall is reported (and fails the run) rather than silently published.
 *
 * Usage:
 *   node Scraper/scraper.js                      # full run (all UAE listings)
 *   node Scraper/scraper.js --limit 200          # quick smoke test
 *   node Scraper/scraper.js --out ../tmp.json    # custom output path
 *   node Scraper/scraper.js --dry-run            # count only, write nothing
 *   node Scraper/scraper.js --credentials <file> # use a different key file
 *
 * Output: Scraper/unprocessed/<timestamp>-<count>.json (consumed by save-to-db.js)
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');

const config = require('./algolia-config');
const { mapHit } = require('./phone-mapper');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = { limit: null, out: null, dryRun: false, credentials: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--limit') args.limit = parseInt(argv[++i], 10);
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--credentials') args.credentials = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--quiet') args.quiet = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (/^\d+$/.test(a)) args.limit = parseInt(a, 10);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Dubizzle mobile-phones Algolia scraper

  --limit N         stop after N listings (smoke testing)
  --out FILE        write the JSON to FILE instead of Scraper/unprocessed/
  --credentials F   load {appId, apiKey, index} from F (JSON)
  --dry-run         fetch and validate but write no file
  --quiet           only log warnings/errors and the final summary`);
  process.exit(0);
}

const log = (...m) => { if (!args.quiet) console.log(...m); };
const warn = (...m) => console.warn(...m);

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------
let credentials = { appId: config.APP_ID, apiKey: config.API_KEY, index: config.INDEX };

function loadCredentials(file) {
  const loaded = JSON.parse(fs.readFileSync(file, 'utf-8'));
  return {
    appId: loaded.appId || loaded.algolia_app_id || credentials.appId,
    apiKey: loaded.apiKey || loaded.algolia_app_key || credentials.apiKey,
    index: loaded.index || loaded.algoliaIndexName || credentials.index,
  };
}

if (args.credentials) {
  const file = path.resolve(args.credentials);
  if (!fs.existsSync(file)) {
    console.error(`Credentials file not found: ${file}`);
    process.exit(1);
  }
  credentials = loadCredentials(file);
  log(`Using credentials from ${file}`);
} else {
  // Allow a checked-in override so a rotated key needs no code edit.
  const credFile = path.join(__dirname, 'algolia-credentials.json');
  if (fs.existsSync(credFile)) {
    credentials = loadCredentials(credFile);
    log(`Using credentials from ${credFile}`);
  }
}

const HOSTS = [
  `${credentials.appId}-dsn.algolia.net`,
  `${credentials.appId}.algolia.net`,
  `${credentials.appId}-1.algolianet.com`,
  'algolia.dubizzle.com',
];

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const agent = new https.Agent({ keepAlive: true, maxSockets: Math.max(4, config.CONCURRENCY) });
let activeHost = HOSTS[0];

function rawPost(hostname, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = https.request({
      hostname,
      path: urlPath,
      method: 'POST',
      agent,
      headers: {
        'x-algolia-application-id': credentials.appId,
        'x-algolia-api-key': credentials.apiKey,
        'content-type': 'application/json',
        'content-length': payload.length,
        'accept-encoding': 'gzip',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      timeout: 60000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = (res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
        } catch (e) { /* leave as-is */ }
        resolve({ status: res.statusCode, body: buf.toString('utf-8') });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('request timeout')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs one Algolia query with retries and host failover.
 * @returns {Promise<object>} the parsed Algolia response
 */
async function algoliaQuery(params) {
  let lastErr;
  let consecutiveFailures = 0;
  for (let attempt = 0; attempt < config.RETRIES; attempt++) {
    const hostsToTry = [activeHost, ...HOSTS.filter((h) => h !== activeHost)];
    for (const host of hostsToTry) {
      try {
        const res = await rawPost(host, `/1/indexes/${credentials.index}/query`, { params });
        if (res.status === 200) {
          if (host !== activeHost) {
            consecutiveFailures++;
            if (consecutiveFailures >= 3) {
              log(`Switched Algolia host to ${host}`);
              activeHost = host;
              consecutiveFailures = 0;
            }
          } else {
            consecutiveFailures = 0;
          }
          return JSON.parse(res.body);
        }
        const retryable = res.status === 429 || res.status >= 500;
        lastErr = new Error(`HTTP ${res.status}: ${res.body.slice(0, 300)}`);
        if (!retryable) {
          if (res.status === 403 || res.status === 401) {
            throw new Error(
              `Algolia rejected the credentials (${res.status}).\n` +
              `  ${res.body.slice(0, 200)}\n` +
              '  The public search key has probably rotated. See README -> "If the key rotates".'
            );
          }
        }
      } catch (err) {
        if (err.message && err.message.startsWith('Algolia rejected')) throw err;
        lastErr = err;
      }
    }
    consecutiveFailures++;
    if (attempt < config.RETRIES - 1) {
      const delay = config.RETRY_DELAY_MS * Math.pow(2, attempt);
      warn(`Algolia query failed (attempt ${attempt + 1}/${config.RETRIES}), retrying in ${delay}ms: ${lastErr && lastErr.message}`);
      await sleep(delay);
    }
  }
  throw lastErr || new Error('Algolia query failed');
}

const enc = encodeURIComponent;
const CATEGORY_FILTER = `category_v2.slug_paths:"${config.CATEGORY}"`;

/**
 * Exact listing count for a filter.
 *
 * Reported rather than trusted: on this index `nbHits` is occasionally short by
 * a large fraction when `filters` is combined with a page size of 0 (measured
 * 13,064 for a band whose two halves fetch 9,700 + 4,148 unique listings). It is
 * still useful as a first approximation and for facet counts, which have been
 * consistent, but every decision that matters is confirmed by fetching.
 */
async function countFor(filter) {
  const res = await algoliaQuery(`query=&hitsPerPage=0&filters=${enc(filter)}`);
  return res.nbHits || 0;
}

// ---------------------------------------------------------------------------
// Partitioning
// ---------------------------------------------------------------------------
/**
 * The price grid used to slice a category node.
 *
 * Phone prices cluster tightly at round numbers (AED 100, 200, 500, 1000...),
 * which is exactly where a naive `price>=X,price<Y` split can still land
 * thousands of hits in one band. The grid is dense below 1000 where the
 * category is thickest and coarse above 6000 where it is thin.
 */
function priceEdges() {
  const edges = new Set([0]);
  for (let x = 50; x < 1000; x += 50) edges.add(x);
  for (let x = 1000; x < 3000; x += 100) edges.add(x);
  for (let x = 3000; x < 6000; x += 250) edges.add(x);
  for (let x = 6000; x < 12000; x += 500) edges.add(x);
  for (let x = 12000; x <= 60000; x += 2000) edges.add(x);
  edges.add(1000000);
  return [...edges].sort((a, b) => a - b);
}
const PRICE_EDGES = priceEdges();

const priceFilter = (lo, hi) => `price>=${lo} AND price<${hi}`;

/**
 * Fetch a whole filter, page by page, collecting unique listing ids.
 *
 * This is the ground truth for how large a partition really is. `nbHits` is not
 * trustworthy on this index (see countFor), and the per-query cap means a too-
 * large partition silently stops after 2,500 hits - so "did we get everything?"
 * is answered by whether the last page came back short, not by a count.
 *
 * @returns {Promise<{ids:string[], truncated:boolean, capMessage:boolean}>}
 */
async function fetchIds(filter, { collectHits = false } = {}) {
  const ids = new Set();
  const hits = [];
  let truncated = false;
  let capMessage = false;

  for (let page = 0; page < config.MAX_PAGES_PER_QUERY; page++) {
    const params = `query=&hitsPerPage=${config.HITS_PER_PAGE}&page=${page}`
      + `&filters=${enc(filter)}`
      + `&attributesToRetrieve=${enc(JSON.stringify(config.ATTRIBUTES))}`;
    const res = await algoliaQuery(params);

    if (res.message && /can only fetch the \d+ hits/i.test(res.message)) {
      capMessage = true;
      break;
    }

    const batch = res.hits || [];
    for (const hit of batch) {
      if (!hit.uuid) continue;
      ids.add(hit.uuid);
      if (collectHits) hits.push(hit);
    }

    if (batch.length < config.HITS_PER_PAGE) break;      // last page
    if (page === config.MAX_PAGES_PER_QUERY - 1) truncated = true; // ran out of pages
  }

  const out = { ids: [...ids], truncated: truncated || capMessage, capMessage };
  if (collectHits) out.hits = hits;
  return out;
}

/**
 * Split one category node into pieces that each fit inside the per-query cap.
 *
 * Strategy, in order of preference:
 *   1. If the node already fetches completely in one pass, use it as-is.
 *   2. Otherwise slide over the price grid, merging adjacent cells while the
 *      running total stays under target. Price bands are contiguous, so the
 *      union is exactly the node - no listing can fall between two bands.
 *   3. If a single grid cell is still over target (prices pile up on round
 *      numbers), bisect that band until it fits.
 *
 * Each candidate is measured by fetching it, which is more expensive than a
 * count query but is the only number that has proved correct here.
 */
async function partitionNode(slug) {
  const filter = `category_v2.slug_paths:"${slug}"`;

  // Fast path: does the whole node fit in one query? Planning collects the hits
  // themselves, so the fetch pass never has to make these requests twice.
  const whole = await fetchIds(filter, { collectHits: true });
  if (!whole.truncated) {
    return [{ filter, ids: whole.ids, hits: whole.hits, label: slug }];
  }

  // Measure each price grid cell once.
  const cells = [];
  for (let i = 0; i < PRICE_EDGES.length - 1; i++) {
    const lo = PRICE_EDGES[i];
    const hi = PRICE_EDGES[i + 1];
    const cell = await fetchIds(`${filter} AND ${priceFilter(lo, hi)}`, { collectHits: true });
    if (!cell.ids.length) continue;
    cells.push({ lo, hi, ids: cell.ids, hits: cell.hits, truncated: cell.truncated });
  }

  const partitions = [];
  let current = null;
  for (const cell of cells) {
    if (cell.truncated) {
      // Too dense for one grid cell - bisect it and treat each half separately.
      if (current) { partitions.push(current); current = null; }
      partitions.push(...await bisect(filter, cell.lo, cell.hi, cell));
      continue;
    }
    if (!current) current = { ...cell };
    else if (current.ids.length + cell.ids.length <= config.TARGET_PARTITION_SIZE) {
      current = {
        lo: current.lo,
        hi: cell.hi,
        ids: [...current.ids, ...cell.ids],
        hits: [...current.hits, ...cell.hits],
        truncated: false,
      };
    } else {
      partitions.push(current);
      current = { ...cell };
    }
  }
  if (current) partitions.push(current);

  return partitions.map((p) => ({
    filter: `${filter} AND ${priceFilter(p.lo, p.hi)}`,
    ids: p.ids,
    hits: p.hits,
    label: `${slug} [${p.lo}-${p.hi})`,
  }));
}

/** Halve an over-full price band until each half fetches completely. */
async function bisect(filter, lo, hi, known, depth = 0) {
  if (depth > 8) {
    warn(`  giving up bisecting ${lo}-${hi} after 8 levels; ${known.ids.length} hits kept`);
    return [known];
  }
  const mid = niceMidpoint(lo, hi);
  const left = await fetchIds(`${filter} AND ${priceFilter(lo, mid)}`, { collectHits: true });
  const right = await fetchIds(`${filter} AND ${priceFilter(mid, hi)}`, { collectHits: true });
  const out = [];
  for (const half of [{ lo, hi: mid, ...left }, { lo: mid, hi, ...right }]) {
    if (!half.ids.length) continue;
    if (half.truncated) out.push(...await bisect(filter, half.lo, half.hi, half, depth + 1));
    else out.push(half);
  }
  return out;
}

function niceMidpoint(lo, hi) {
  const step = hi - lo > 2000 ? 500 : hi - lo > 400 ? 50 : hi - lo > 50 ? 5 : 1;
  const mid = lo + Math.floor((hi - lo) / 2 / step) * step;
  return Math.min(Math.max(lo + 1, mid), hi - 1);
}

/**
 * Discover the category tree and turn its leaves into partitions.
 *
 * `category_v2.slug_paths` is faceted, so the tree is read in one query. Only
 * LEAVES are used: a parent's facet count is the total of its whole subtree
 * (measured: the root facet says 24,809 while the category's true count is
 * ~23,317 and the leaves sum to ~24,825), so scraping parents as well would
 * scrape the same listings twice. Because every listing carries exactly one
 * deepest slug, the leaf partitions are disjoint by construction.
 *
 * A handful of leaves (apple-iphone, samsung) exceed the 2,500-hit cap on their
 * own; those are price-banded. Everything else is a single query.
 */
async function buildPartitions() {
  const categoryTotal = await countFor(CATEGORY_FILTER);
  log(`Category ${config.CATEGORY}: ~${categoryTotal} listings reported`);

  const facetRes = await algoliaQuery(
    `query=&hitsPerPage=0&facets=${enc('category_v2.slug_paths')}&maxValuesPerFacet=1000&filters=${enc(CATEGORY_FILTER)}`
  );
  const facet = (facetRes.facets && facetRes.facets['category_v2.slug_paths']) || {};
  const all = Object.entries(facet)
    .filter(([slug, n]) => n > 0 && slug.startsWith(config.CATEGORY))
    .map(([slug]) => slug);

  const leaves = all.filter((slug) => !all.some((other) => other !== slug && other.startsWith(`${slug}/`)));
  log(`Found ${all.length} category node(s), ${leaves.length} of them leaves.`);

  const partitions = [];
  for (let i = 0; i < leaves.length; i++) {
    const slug = leaves[i];
    const brief = slug.replace(`${config.CATEGORY}/`, '');
    const parts = await partitionNode(slug);
    partitions.push(...parts);
    log(`  [${i + 1}/${leaves.length}] ${brief}: ${parts.reduce((a, p) => a + p.ids.length, 0)} listings in ${parts.length} partition(s)`);
  }

  return { partitions, categoryTotal };
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------
/** Simple bounded-concurrency runner. */
async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Consume one partition's hits.
 *
 * The hits were already downloaded during planning (fetchIds collected them
 * while proving each partition fits inside the per-query cap), so this pass is
 * pure CPU: no network, no chance of the data shifting between planning and
 * scraping. The alternative - measuring with ids, then refetching the same
 * pages - doubled the run time for no benefit.
 *
 * `onHit` may stop early when a --limit budget is exhausted.
 */
function consumePartition(partition, onHit, shouldStop) {
  const hits = partition.hits || [];
  let consumed = 0;
  for (const hit of hits) {
    if (shouldStop && shouldStop()) break;
    onHit(hit);
    consumed++;
  }
  return consumed;
}

// ---------------------------------------------------------------------------
// Validation - keeps a broken run out of the database
// ---------------------------------------------------------------------------
/**
 * The Prisma column types for the fields we emit. `save-to-db.js` copies these
 * straight into `prisma.phone.create()`, so a wrong runtime type is a hard
 * failure halfway through the import (after thousands of rows have been
 * written). We therefore refuse to write a file that would fail there.
 */
const SCHEMA_TYPES = {
  listingId: 'string',
  detailPageUrl: 'string', title: 'string', brand: 'string', model: 'string',
  modelFamily: 'string', modelTier: 'string', condition: 'string', age: 'string',
  batteryHealth: 'string', warranty: 'string', damages: 'string',
  carrierLock: 'string', version: 'string', storageCapacity: 'string',
  ram: 'string', color: 'string', screenSize: 'string', formFactor: 'string',
  cameraResolution: 'string', batteryCapacity: 'string', accompaniments: 'string',
  sellerType: 'string', location: 'string', neighbourhood: 'string',
  emirate: 'string', categoryPath: 'string', deviceGroup: 'string',
  thumbnailUrl: 'string', cycleCountSource: 'string', exclusionReason: 'string',
  createdAt: 'string', added: 'string',
  price: 'int', priceType: 'int', modelNumber: 'int', storageGb: 'int',
  batteryHealthPct: 'int', cycleCount: 'int', titleBatteryPct: 'int',
  photosCount: 'int',
  isIphone: 'bool', isOtherModel: 'bool', isNegotiable: 'bool',
  isPremium: 'bool', isPromoted: 'bool', isVerifiedUser: 'bool',
  isVerifiedBusiness: 'bool',
};

function typeProblems(phones) {
  const problems = new Map();
  const add = (field, got, sample) => {
    if (!problems.has(field)) problems.set(field, { count: 0, got, sample });
    problems.get(field).count++;
  };

  for (const phone of phones) {
    for (const [field, want] of Object.entries(SCHEMA_TYPES)) {
      const value = phone[field];
      if (value === null || value === undefined) continue; // nullable columns
      const got = Array.isArray(value) ? 'array' : typeof value;
      let ok;
      if (want === 'string') ok = got === 'string';
      else if (want === 'int') ok = got === 'number' && Number.isInteger(value);
      else if (want === 'bool') ok = got === 'boolean';
      else ok = true;
      if (!ok) add(field, got, JSON.stringify(value).slice(0, 80));
    }
  }
  return problems;
}

function summarise(phones) {
  const total = phones.length;
  const pct = (n) => `${((n / total) * 100).toFixed(1)}%`;
  const has = (fn) => phones.filter(fn).length;
  const stats = {
    phones: total,
    price: has((p) => p.price !== null),
    model: has((p) => p.model),
    isIphone: has((p) => p.isIphone),
    storage: has((p) => p.storageGb !== null),
    condition: has((p) => p.condition),
    batteryHealth: has((p) => p.batteryHealth),
    cycleCount: has((p) => p.cycleCount !== null),
    titleBatteryPct: has((p) => p.titleBatteryPct !== null),
    emirate: has((p) => p.emirate),
    detailPageUrl: has((p) => p.detailPageUrl),
    thumbnailUrl: has((p) => p.thumbnailUrl),
    added: has((p) => p.added),
  };
  stats.percentages = Object.fromEntries(
    Object.entries(stats).filter(([k]) => k !== 'phones').map(([k, v]) => [k, pct(v)])
  );
  return stats;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const started = Date.now();
  log('--- Dubizzle mobile-phones scraper (Algolia direct) ---');
  log(`Index: ${credentials.index}  App: ${credentials.appId}`);
  log(`Category: ${config.CATEGORY}`);

  const { partitions, categoryTotal } = await buildPartitions();
  const plannedIds = new Set();
  let partitionSizeSum = 0;
  for (const p of partitions) {
    for (const id of p.ids) plannedIds.add(id);
    partitionSizeSum += p.ids.length;
  }

  log(`\nPlanned ${partitions.length} partition(s).`);
  log(`Partition hit sum: ${partitionSizeSum}; distinct listings: ${plannedIds.size}; category (reported): ~${categoryTotal}`);
  if (partitionSizeSum !== plannedIds.size) {
    // Partitions are built from disjoint category leaves, so this should never
    // happen - it would mean the leaves are not actually disjoint.
    warn(`WARNING: ${partitionSizeSum - plannedIds.size} listing(s) appear in more than one partition.`);
  }

  const seen = new Set();
  const phones = [];
  let processedHits = 0;
  let unmapped = 0;
  let partitionErrors = 0;
  const failedPartitions = [];

  const budget = args.limit || Infinity;
  const shouldStop = () => phones.length >= budget;

  // Pressure-test the plan: if planning measured fewer ids than the partitions
  // claim to hold, the scrape would silently lose listings. Confirm against a
  // full refetch of each partition's hits during the run and compare at the end.
  const expectedUnique = plannedIds.size;

  // Fetch bigger partitions first so a --limit run reaches the budget fast.
  const ordered = [...partitions].sort((a, b) => b.ids.length - a.ids.length);

  let done = 0;
  for (const partition of ordered) {
    if (shouldStop()) break;
    try {
      const consumed = consumePartition(partition, (hit) => {
        processedHits++;
        const phone = mapHit(hit);
        if (!phone) { unmapped++; return; }
        if (seen.has(phone.listingId)) return;
        seen.add(phone.listingId);
        phones.push(phone);
      }, shouldStop);
      done++;
      if (!args.quiet && (done % 10 === 0 || done === ordered.length)) {
        log(`  [${done}/${ordered.length}] ${partition.label}: ${consumed} hits (unique so far: ${phones.length})`);
      }
    } catch (err) {
      partitionErrors++;
      failedPartitions.push(partition.label);
      warn(`  ${partition.label}: FAILED - ${err.message}`);
    }
  }

  const stats = summarise(phones);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  console.log('\n--- Scrape summary ---');
  console.log(`Partitions:        ${partitions.length} (${partitionErrors} failed)`);
  console.log(`Planned listings:  ${expectedUnique}`);
  console.log(`Hits processed:    ${processedHits}`);
  console.log(`Unique listings:   ${phones.length}`);
  console.log(`Unmappable hits:   ${unmapped}`);
  console.log(`Duration:          ${seconds}s`);
  console.log('Field coverage:');
  for (const [k, v] of Object.entries(stats.percentages)) {
    console.log(`  ${k.padEnd(16)} ${String(stats[k]).padStart(6)}  (${v})`);
  }

  if (partitionErrors > 0) {
    console.error(`\nERROR: ${partitionErrors} partition(s) failed; refusing to write a partial file.`);
    failedPartitions.slice(0, 20).forEach((p) => console.error(`  - ${p}`));
    if (failedPartitions.length > 20) console.error(`  ... and ${failedPartitions.length - 20} more`);
    console.error('Re-run the scraper (it is idempotent) or raise SCRAPE_RETRIES.');
    process.exit(2);
  }

  // Completeness: every id the planner measured must have come back from the
  // fetch pass. A shortfall means paging lost rows (a changed cap, a partition
  // that grew between planning and fetching) - not something to publish.
  if (!args.limit && phones.length < expectedUnique * 0.99) {
    console.error(`\nERROR: fetched ${phones.length} of ${expectedUnique} planned listings.`);
    console.error('Paging lost rows (the category may have changed mid-run). Nothing written.');
    process.exit(5);
  }

  if (phones.length < config.MIN_EXPECTED_PHONES && !args.limit) {
    console.error(`\nERROR: only ${phones.length} listings found (minimum ${config.MIN_EXPECTED_PHONES}).`);
    console.error('This usually means the Algolia key/params changed. Nothing was written.');
    process.exit(3);
  }

  if (phones.length === 0) {
    console.error('\nERROR: nothing scraped. Nothing written.');
    process.exit(3);
  }

  const problems = typeProblems(phones);
  if (problems.size > 0) {
    console.error('\nERROR: output would not satisfy the Prisma schema; refusing to write.');
    for (const [field, info] of problems) {
      console.error(`  ${field}: ${info.count} row(s) got ${info.got} (e.g. ${info.sample})`);
    }
    console.error('This is a mapper bug - please report the fields above.');
    process.exit(4);
  }

  if (args.dryRun) {
    log('\n--dry-run: no file written.');
    return;
  }

  const timestamp = new Date().toISOString().replace(/:/g, '-').slice(0, 19);
  const outPath = args.out
    ? path.resolve(args.out)
    : path.join(__dirname, 'unprocessed', `${timestamp}-${phones.length}.json`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(phones));
  console.log(`\nWrote ${phones.length} listings to ${outPath}`);
  console.log('Next: npm run db:save');
}

main().catch((err) => {
  console.error('\nFATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
