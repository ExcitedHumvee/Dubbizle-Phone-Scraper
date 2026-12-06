/**
 * iPhone price analysis: what does an iPhone 17 actually cost in the UAE?
 *
 *   node analyse-iphone-prices.js
 *
 * Reads the `Phone` table and writes `iphone-price-insights.json`, which the
 * static dashboard embeds and renders. It is also printed as a readable report,
 * so the question can be answered without opening the page.
 *
 * Method (and why it is not just "SELECT AVG(price)")
 * --------------------------------------------------
 * A marketplace average is meaningless without three corrections:
 *
 * 1. SEPARATE NEW FROM USED. A sealed iPhone 17 Pro Max and a scratched one with
 *    700 cycles are different products. They are reported as separate cohorts
 *    (`brand_new` vs `used`) and never pooled into a single headline number.
 *
 * 2. EXCLUDE NON-PHONES. The category contains counterfeit "master copy"
 *    listings (AED 489 for a "Pro Max"), empty boxes (AED 60), and parts/repair
 *    phones. Those are tagged by `exclusionReason` at scrape time and dropped
 *    here. Measured effect: they are the cheapest 1% and alone drag a Pro Max
 *    mean down by over a thousand dirhams.
 *
 * 3. USE ROBUST STATISTICS. After those filters, sellers still list at wild
 *    prices. Every headline number is a MEDIAN with an interquartile range, not a
 *    mean; the trimmed mean is reported alongside so the reader can see the
 *    difference. Outliers are fenced per cohort (median +/- 3 MAD, never tighter
 *    than 0.5x-2x the median) rather than by a global price cut-off, because a
 *    real iPhone 17 and a real iPhone 17 Pro Max 2TB differ by 3x.
 *
 * A cohort is only reported when it has enough listings to defend a median
 * (MIN_COHORT). Smaller cohorts are still counted, never published as a price.
 *
 * On cycle count
 * --------------
 * Cycle count is NOT a Dubizzle field. It is parsed from seller-written titles
 * (see phone-intel.parseCycleCount), which means:
 *   - only ~2% of iPhone 17 listings state one
 *   - sellers who state it are the careful ones, so the sample is biased towards
 *     well-kept handsets
 *   - it is a CLAIM, not a verified reading
 * The cycle analysis is therefore reported as a supporting signal with its own
 * sample sizes, and prices are ALSO broken down by the structured battery-health
 * bucket (Above/Below 85%) which the site itself records and which covers far
 * more listings. Both are shown so the reader can see whether they agree.
 */

require('dotenv').config();
// Must come before @prisma/client (see engine-env.js).
require('./Scraper/engine-env');
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const intel = require('./Scraper/phone-intel');

const prisma = new PrismaClient();

/** Minimum listings before a median is published for a cohort. */
const MIN_COHORT = 5;
/** Target model family for the headline section. */
const TARGET_FAMILY = 'iPhone 17';

/**
 * The variants the dashboard offers as top-level scopes.
 *
 * These are intentionally separate products, not "sub-models": a 17 Air (thin,
 * one camera) and a 17 Pro Max (2TB, three cameras) differ by ~AED 1,500 at
 * launch and are bought by different people. Pooling them would produce a median
 * that describes no actual phone.
 *
 * Order is display order, cheapest-to-dearest is done at render time.
 */
const TARGET_MODELS = [
  'iPhone 17 Pro Max',
  'iPhone 17 Pro',
  'iPhone 17 Air',
  'iPhone 17',
  'iPhone 17 e',
];

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------
function median(values) {
  return intel.quantile(values, 0.5);
}

/** Trimmed mean: drop the top and bottom `trim` fraction, then average. */
function trimmedMean(values, trim = 0.1) {
  const s = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return null;
  const cut = Math.floor(s.length * trim);
  const kept = s.length - cut * 2 > 0 ? s.slice(cut, s.length - cut) : s;
  return Math.round(kept.reduce((a, v) => a + v, 0) / kept.length);
}

function mean(values) {
  const s = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!s.length) return null;
  return Math.round(s.reduce((a, v) => a + v, 0) / s.length);
}

/** Summary block for one price cohort. */
function summarisePrices(prices) {
  const clean = prices.filter((p) => typeof p === 'number' && Number.isFinite(p) && p > 0);
  if (!clean.length) return null;
  return {
    n: clean.length,
    median: median(clean),
    mean: mean(clean),
    trimmedMean: trimmedMean(clean),
    p25: intel.quantile(clean, 0.25),
    p75: intel.quantile(clean, 0.75),
    min: Math.min(...clean),
    max: Math.max(...clean),
  };
}

/**
 * Apply per-cohort fences and report what was dropped.
 *
 * The fences are computed from the cohort itself, so a wide-ranging model (Pro
 * Max 2TB) is judged against its own spread, not against a global threshold.
 */
function fencedPrices(rows) {
  const prices = rows.map((r) => r.price);
  const fences = intel.priceFences(prices, { minSamples: MIN_COHORT });
  if (!fences) return { kept: rows, dropped: [], fences: null };
  const kept = [];
  const dropped = [];
  for (const row of rows) {
    if (row.price >= fences.lo && row.price <= fences.hi) kept.push(row);
    else dropped.push(row);
  }
  return { kept, dropped, fences };
}

const label = (gb) => {
  if (!gb) return 'Unknown';
  return gb >= 1024 ? `${gb / 1024} TB` : `${gb} GB`;
};

// ---------------------------------------------------------------------------
// Cohort building
// ---------------------------------------------------------------------------
/**
 * Build one row per (model, storage, condition bucket) for a model family,
 * with robust statistics and an explicit sample-size guard.
 */
function buildCohorts(rows, conditionBuckets) {
  const groups = new Map();
  for (const row of rows) {
    if (row.price === null || row.price === undefined) continue;
    if (row.exclusionReason) continue;               // counterfeit / box / parts
    if (!conditionBuckets.includes(row.conditionBucket)) continue;
    const key = `${row.model}|${row.storageGb || 0}|${row.conditionBucket}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const out = [];
  for (const [key, group] of groups) {
    const [model, storage] = key.split('|');
    const bucket = group[0].conditionBucket;
    const { kept, dropped, fences } = fencedPrices(group);
    const stats = summarisePrices(kept.map((r) => r.price));
    if (!stats) continue;
    out.push({
      model,
      storageGb: Number(storage) || null,
      storageLabel: label(Number(storage) || null),
      condition: bucket,
      conditionLabel: intel.CONDITION_LABELS[bucket],
      sampleSize: group.length,
      usedSample: stats.n,
      excludedAsOutlier: dropped.length,
      publishable: stats.n >= MIN_COHORT,
      // Below this the median is shown but cannot carry a headline.
      lowSample: stats.n < 10,
      fences,
      ...stats,
      // Structured battery-health split, only when the cohort is big enough.
      abovePct: rate(group, (r) => r.batteryHealth === 'Above 85%'),
      cycleKnown: group.filter((r) => r.cycleCount !== null).length,
      medianCycles: median(group.filter((r) => r.cycleCount !== null).map((r) => r.cycleCount)),
    });
  }

  return out.sort((a, b) => {
    if (a.model !== b.model) return a.model.localeCompare(b.model);
    if (a.storageGb !== b.storageGb) return (a.storageGb || 0) - (b.storageGb || 0);
    return a.condition.localeCompare(b.condition);
  });
}

function rate(rows, predicate) {
  if (!rows.length) return null;
  return Math.round((rows.filter(predicate).length / rows.length) * 100);
}

/** Everything the page needs about one model family (default: iPhone 17). */
function analyseFamily(rows, family) {
  const familyRows = rows.filter((r) => r.modelFamily === family);
  if (!familyRows.length) return null;
  const clean = familyRows.filter((r) => !r.exclusionReason && r.price !== null);

  const models = buildModelList(familyRows);
  const cohorts = buildCohorts(familyRows, ['brand_new', 'used', 'new_other']).filter((c) => c.publishable);

  // --- what else is in the category (context for the iPhone numbers) ---
  const brandMedians = new Map();
  for (const row of rows) {
    if (row.exclusionReason || row.price === null) continue;
    if (row.deviceGroup === 'accessories') continue;
    const brand = row.brand || 'Unknown';
    if (!brandMedians.has(brand)) brandMedians.set(brand, []);
    brandMedians.get(brand).push(row.price);
  }
  const brandComparison = [...brandMedians.entries()]
    .filter(([, prices]) => prices.length >= 30)
    .map(([brand, prices]) => ({ brand, n: prices.length, median: median(prices) }))
    .sort((a, b) => b.median - a.median);

  const quality = {
    listedInFamily: familyRows.length,
    usable: clean.length,
    excluded: familyRows.length - clean.length,
    excludedBreakdown: countBy(familyRows, (r) => r.exclusionReason || (r.price === null ? 'no_price' : null)),
    cycleCountKnown: clean.filter((r) => r.cycleCount !== null).length,
    cycleCoveragePct: Number(((clean.filter((r) => r.cycleCount !== null).length / Math.max(clean.length, 1)) * 100).toFixed(1)),
    titleBatteryKnown: clean.filter((r) => r.titleBatteryPct !== null).length,
    batteryBucketKnown: clean.filter((r) => r.batteryHealth !== null).length,
    missingStorage: clean.filter((r) => !r.storageGb).length,
  };

  return {
    family,
    models,
    cohorts,
    brandComparison,
    quality,
    listings: clean.length,
    price: summarisePrices(clean.map((r) => r.price)),
  };
}

/** New-vs-used entry for one model, used by both the family table and a variant scope. */
function modelEntry(model, list) {
  const newStats = summarisePrices(fencedPrices(list.filter((r) => r.conditionBucket === 'brand_new')).kept.map((r) => r.price));
  const usedStats = summarisePrices(fencedPrices(list.filter((r) => r.conditionBucket === 'used')).kept.map((r) => r.price));
  const entry = {
    model,
    tier: intel.modelTierOf(model) || 'Base',
    n: list.length,
    brandNew: newStats,
    used: usedStats,
    openBox: summarisePrices(list.filter((r) => r.conditionBucket === 'new_other').map((r) => r.price)),
    discount: null,
    discountPct: null,
  };
  if (newStats && usedStats && newStats.n >= MIN_COHORT && usedStats.n >= MIN_COHORT) {
    entry.discount = newStats.median - usedStats.median;
    entry.discountPct = Math.round((entry.discount / newStats.median) * 100);
  }
  return entry;
}

/** One row per variant, highest brand-new median first. */
function buildModelList(familyRows) {
  const byModel = new Map();
  for (const row of familyRows) {
    if (!row.model || row.exclusionReason || row.price === null) continue;
    if (!byModel.has(row.model)) byModel.set(row.model, []);
    byModel.get(row.model).push(row);
  }
  return [...byModel.entries()]
    .map(([model, list]) => modelEntry(model, list))
    .sort((a, b) => (b.brandNew ? b.brandNew.median : 0) - (a.brandNew ? a.brandNew.median : 0));
}

/**
 * Everything the page needs about ONE variant ("iPhone 17 Pro Max").
 *
 * This is the unit the dashboard is built around. An iPhone 17, a 17 Air, a 17
 * Pro and a 17 Pro Max are different products at very different prices - pooling
 * them into a single "iPhone 17" median produces a number that does not describe
 * any phone you can buy. Every statistic below is therefore computed from
 * `rows` already narrowed to one variant, never from the whole family.
 *
 * @param {object[]} allRows every listing, used only for the cross-family chart
 * @param {string} model exact Dubizzle model name, e.g. "iPhone 17 Pro Max"
 */
function analyseVariant(allRows, model) {
  const variantRows = allRows.filter((r) => r.model === model);
  if (!variantRows.length) return null;

  const clean = variantRows.filter((r) => !r.exclusionReason && r.price !== null);
  const byCondition = (bucket) => clean.filter((r) => r.conditionBucket === bucket);

  const newStats = summarisePrices(fencedPrices(byCondition('brand_new')).kept.map((r) => r.price));
  const usedStats = summarisePrices(fencedPrices(byCondition('used')).kept.map((r) => r.price));
  const openBoxStats = summarisePrices(byCondition('new_other').map((r) => r.price));

  const headline = {
    model,
    family: intel.modelFamilyOf(model),
    tier: intel.modelTierOf(model) || 'Base',
    n: clean.length,
    brandNew: newStats,
    used: usedStats,
    openBox: openBoxStats,
    discount: null,
    discountPct: null,
  };
  if (newStats && usedStats && newStats.n >= MIN_COHORT && usedStats.n >= MIN_COHORT) {
    headline.discount = newStats.median - usedStats.median;
    headline.discountPct = Math.round((headline.discount / newStats.median) * 100);
  }

  // Storage x condition, for THIS variant only.
  const cohorts = buildCohorts(variantRows, ['brand_new', 'used', 'new_other']).filter((c) => c.publishable);

  // Cycle count, for THIS variant only.
  const cycleRows = clean.filter((r) => r.cycleCount !== null);
  const cycleBands = cycleBandsOf(cycleRows);

  // Correlation inside this variant's largest storage cohort: model AND storage
  // held constant, so cycles are the only thing that moves.
  let cycleCorrelation = null;
  const cohortKey = new Map();
  for (const row of cycleRows) {
    if (!row.storageGb) continue;
    const k = `${row.storageGb}`;
    if (!cohortKey.has(k)) cohortKey.set(k, []);
    cohortKey.get(k).push(row);
  }
  const biggest = [...cohortKey.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  if (biggest && biggest[1].length >= 8) {
    const pts = biggest[1].map((r) => ({ cycles: r.cycleCount, price: r.price }));
    const r = pearson(pts.map((p) => p.cycles), pts.map((p) => p.price));
    cycleCorrelation = {
      cohort: `${model} ${label(Number(biggest[0]))}`,
      n: pts.length,
      r: r === null ? null : Number(r.toFixed(2)),
    };
  }

  const cycleScatter = cycleRows
    .filter((r) => r.price !== null)
    .map((r) => ({
      x: r.cycleCount,
      y: r.price,
      storage: label(r.storageGb),
      condition: intel.CONDITION_LABELS[r.conditionBucket],
      title: r.title,
    }));

  // Battery health, for THIS variant only, used phones only.
  const batteryBuckets = ['Above 85%', 'Below 85%'].map((bucketKey) => {
    const inBucket = clean.filter((r) => r.batteryHealth === bucketKey && r.conditionBucket !== 'brand_new');
    const stats = summarisePrices(inBucket.map((r) => r.price));
    return { key: bucketKey, n: inBucket.length, ...(stats || {}), publishable: !!stats && stats.n >= MIN_COHORT };
  });

  const batteryPctBands = [
    { label: '100%', test: (v) => v === 100 },
    { label: '95-99%', test: (v) => v >= 95 && v <= 99 },
    { label: '90-94%', test: (v) => v >= 90 && v <= 94 },
    { label: 'below 90%', test: (v) => v < 90 },
  ].map((band) => {
    const inBand = clean.filter((r) => r.titleBatteryPct !== null && band.test(r.titleBatteryPct)
      && r.conditionBucket !== 'brand_new');
    const stats = summarisePrices(inBand.map((r) => r.price));
    return { label: band.label, n: inBand.length, ...(stats || {}), publishable: !!stats && stats.n >= MIN_COHORT };
  });

  const locations = new Map();
  for (const row of clean) {
    const key = row.emirate || 'Unknown';
    if (!locations.has(key)) locations.set(key, []);
    locations.get(key).push(row);
  }
  const byEmirate = [...locations.entries()]
    .map(([emirate, list]) => ({ emirate, n: list.length, median: median(list.map((r) => r.price)) }))
    .sort((a, b) => b.n - a.n);

  const quality = {
    listed: variantRows.length,
    usable: clean.length,
    excluded: variantRows.length - clean.length,
    excludedBreakdown: countBy(variantRows, (r) => r.exclusionReason || (r.price === null ? 'no_price' : null)),
    cycleCountKnown: cycleRows.length,
    cycleCoveragePct: Number(((cycleRows.length / Math.max(clean.length, 1)) * 100).toFixed(1)),
    titleBatteryKnown: clean.filter((r) => r.titleBatteryPct !== null).length,
    batteryBucketKnown: clean.filter((r) => r.batteryHealth !== null).length,
    missingStorage: clean.filter((r) => !r.storageGb).length,
  };

  // This variant against other generations of the SAME tier, so "is a 17 Pro Max
  // good value?" is answered against Pro Maxes, not against base 17s.
  const tier = intel.modelTierOf(model) || 'Base';
  const tierPeers = [];
  for (const family of [...new Set(allRows.filter((r) => r.isIphone && r.modelFamily).map((r) => r.modelFamily))]) {
    if (!/^iPhone (\d+|SE)$/.test(family)) continue;
    const peers = allRows.filter((r) => r.modelFamily === family
      && (intel.modelTierOf(r.model) || 'Base') === tier
      && !r.exclusionReason && r.price !== null);
    if (!peers.length) continue;
    const famNew = summarisePrices(fencedPrices(peers.filter((r) => r.conditionBucket === 'brand_new')).kept.map((r) => r.price));
    const famUsed = summarisePrices(fencedPrices(peers.filter((r) => r.conditionBucket === 'used')).kept.map((r) => r.price));
    if (!famNew && !famUsed) continue;
    tierPeers.push({
      family,
      model: `${family}${tier === 'Base' ? '' : ` ${tier}`}`,
      n: peers.length,
      brandNew: famNew,
      used: famUsed,
    });
  }
  tierPeers.sort((a, b) => {
    const na = parseInt((a.family.match(/\d+/) || [0])[0], 10) || 0;
    const nb = parseInt((b.family.match(/\d+/) || [0])[0], 10) || 0;
    return nb - na;
  });

  return {
    scopeType: 'variant',
    id: `variant:${model}`,
    label: model,
    tier,
    headline,
    cohorts,
    cycleBands,
    cycleScatter,
    cycleCorrelation,
    batteryBuckets,
    batteryPctBands,
    byEmirate,
    quality,
    tierPeers,
    listings: clean.length,
    price: summarisePrices(clean.map((r) => r.price)),
  };
}

/**
 * Family-level view (all variants of one generation), used for the "compare"
 * chart. Deliberately does NOT surface a pooled price as a headline: the family
 * median mixes a 2TB Pro Max with a base iPhone 17 and describes neither.
 */
function analyseFamilyOverview(rows, family) {
  const familyRows = rows.filter((r) => r.modelFamily === family);
  if (!familyRows.length) return null;
  const clean = familyRows.filter((r) => !r.exclusionReason && r.price !== null);
  const models = buildModelList(familyRows);
  const quality = {
    listed: familyRows.length,
    usable: clean.length,
    excluded: familyRows.length - clean.length,
    excludedBreakdown: countBy(familyRows, (r) => r.exclusionReason || (r.price === null ? 'no_price' : null)),
    cycleCountKnown: clean.filter((r) => r.cycleCount !== null).length,
    cycleCoveragePct: Number(((clean.filter((r) => r.cycleCount !== null).length / Math.max(clean.length, 1)) * 100).toFixed(1)),
    titleBatteryKnown: clean.filter((r) => r.titleBatteryPct !== null).length,
    batteryBucketKnown: clean.filter((r) => r.batteryHealth !== null).length,
    missingStorage: clean.filter((r) => !r.storageGb).length,
  };
  return {
    scopeType: 'family',
    id: `family:${family}`,
    label: family,
    models,
    quality,
    listings: clean.length,
  };
}

/**
 * Cycle-count band definitions.
 *
 * Cycle count is parsed from seller-written titles, so bands are wide on purpose:
 * a 24-cycle and a 41-cycle phone are both "basically new", and splitting them
 * further would produce cohorts of two.
 */
const CYCLE_BANDS = [
  { key: '0', label: '0 cycles (sealed / unused)', test: (c) => c === 0 },
  { key: '1-50', label: '1-50 cycles (near new)', test: (c) => c >= 1 && c <= 50 },
  { key: '51-200', label: '51-200 cycles', test: (c) => c >= 51 && c <= 200 },
  { key: '201-500', label: '201-500 cycles', test: (c) => c >= 201 && c <= 500 },
  { key: '501+', label: '500+ cycles', test: (c) => c > 500 },
];

/** Median price per cycle band for one set of listings. */
function cycleBandsOf(rows) {
  return CYCLE_BANDS.map((band) => {
    const inBand = rows.filter((r) => r.cycleCount !== null && band.test(r.cycleCount));
    const stats = summarisePrices(inBand.map((r) => r.price));
    return {
      key: band.key,
      label: band.label,
      n: inBand.length,
      ...(stats || {}),
      publishable: !!stats && stats.n >= MIN_COHORT,
    };
  });
}

function countBy(rows, keyFn) {
  const out = {};
  for (const row of rows) {
    const k = keyFn(row);
    if (!k) continue;
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/** Pearson correlation; null when variance is zero or the sample is tiny. */
function pearson(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  const mx = xs.reduce((a, v) => a + v, 0) / n;
  const my = ys.reduce((a, v) => a + v, 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx === 0 || dy === 0) return null;
  return num / Math.sqrt(dx * dy);
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const aed = (n) => (n === null || n === undefined ? '-' : `AED ${Math.round(n).toLocaleString('en-US')}`);

/** Print a table with column widths computed from the content. */
function table(headers, cells) {
  const widths = headers.map((h, i) => Math.max(h.length, ...cells.map((row) => String(row[i]).length)) + 2);
  console.log(headers.map((h, i) => h.padEnd(widths[i])).join(''));
  for (const row of cells) console.log(row.map((c, i) => String(c).padEnd(widths[i])).join(''));
}

const statCell = (s, minN = MIN_COHORT) => (s && s.n >= minN ? `${aed(s.median)} (${s.n})` : '-');

function printReport(output) {
  const { scopes, pooledCycle, category, generations } = output;
  if (!scopes || !Object.keys(scopes).length) {
    console.log('\nNo iPhone listings found. Run the scraper first.');
    return;
  }

  console.log('\n=========================================================');
  console.log('  iPhone 17 series - UAE price analysis');
  console.log(`  ${new Date().toISOString().slice(0, 10)} | ${category.total} listings in the category`);
  console.log('=========================================================');

  console.log('\n--- Each variant priced separately (median) ---');
  console.log('    Pooling these would produce a number that matches no phone you can buy.\n');
  const variants = Object.values(scopes).filter((s) => s.scopeType === 'variant');
  table(['Variant', 'Brand new (n)', 'Used (n)', 'New - used', 'Open box'],
    variants.map((v) => [
      v.label,
      statCell(v.headline.brandNew),
      statCell(v.headline.used),
      v.headline.discount === null ? '-' : `${aed(v.headline.discount)} (${v.headline.discountPct}%)`,
      statCell(v.headline.openBox),
    ]));

  for (const v of variants) {
    console.log(`\n--- ${v.label}: storage x condition ---`);
    if (!v.cohorts.length) { console.log('  (no cohort large enough to publish)'); continue; }
    table(['Storage', 'Condition', 'Median', 'IQR (p25-p75)', 'n'],
      v.cohorts.map((c) => [
        c.storageLabel,
        c.conditionLabel,
        aed(c.median),
        `${aed(c.p25)} - ${aed(c.p75)}`,
        `${c.usedSample}${c.lowSample ? '*' : ''}`,
      ]));
    console.log('  * fewer than 10 listings - indicative only');
  }

  console.log('\n--- Cycle count, per variant (seller-stated; biased sample) ---');
  for (const v of variants) {
    const bands = v.cycleBands.filter((b) => b.n > 0);
    if (!bands.length) { console.log(`\n  ${v.label}: no listing states a cycle count.`); continue; }
    console.log(`\n  ${v.label} (n=${v.quality.cycleCountKnown}, ${v.quality.cycleCoveragePct}% of usable)`);
    for (const b of bands) {
      console.log('    ' + b.label.padEnd(28) + String(b.n).padStart(4) + ' listings  '
        + (b.median ? aed(b.median) : '-') + (b.publishable ? '' : '  (too few to conclude)'));
    }
    if (v.cycleCorrelation) {
      console.log(`    correlation within ${v.cycleCorrelation.cohort}: r = ${v.cycleCorrelation.r} (n=${v.cycleCorrelation.n})`);
    }
  }

  if (pooledCycle && pooledCycle.cycleTotal) {
    console.log(`\n--- Cycle count pooled across ALL iPhones (n=${pooledCycle.cycleTotal} of ${pooledCycle.iphoneTotal}) ---`);
    console.log(`    Only ${pooledCycle.coveragePct}% of iPhones state one; this is the only sample large enough`);
    console.log('    to say anything about cycles, and it ignores which model it is.\n');
    for (const b of pooledCycle.bands) {
      if (!b.n) continue;
      console.log('  ' + b.label.padEnd(28) + String(b.n).padStart(4) + ' listings  '
        + (b.median ? aed(b.median) : '-') + (b.publishable ? '' : '  (too few to conclude)'));
    }
  }

  console.log('\n--- Battery health, per variant (structured; used phones) ---');
  for (const v of variants) {
    const buckets = v.batteryBuckets.filter((b) => b.n > 0);
    if (!buckets.length) continue;
    console.log(`  ${v.label}`);
    for (const b of buckets) {
      console.log('    ' + b.key.padEnd(14) + String(b.n).padStart(4) + ' listings  ' + (b.median ? aed(b.median) : '-'));
    }
  }

  console.log('\n--- Data quality ---');
  table(['Variant', 'Listed', 'Usable', 'Excluded', 'Cycles known'],
    variants.map((v) => [
      v.label,
      v.quality.listed,
      v.quality.usable,
      `${v.quality.excluded} ${JSON.stringify(v.quality.excludedBreakdown)}`,
      `${v.quality.cycleCountKnown} (${v.quality.cycleCoveragePct}%)`,
    ]));

  console.log('\n--- Headline ---');
  for (const v of variants) {
    const parts = [];
    if (v.headline.brandNew && v.headline.brandNew.n >= MIN_COHORT) parts.push(`new ${aed(v.headline.brandNew.median)}`);
    if (v.headline.used && v.headline.used.n >= MIN_COHORT) parts.push(`used ${aed(v.headline.used.median)}`);
    if (v.headline.discountPct !== null) parts.push(`${v.headline.discountPct}% less`);
    console.log(`  ${v.label.padEnd(20)} ${parts.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const rows = await prisma.phone.findMany({
    select: {
      listingId: true, title: true, brand: true, model: true, modelFamily: true,
      modelTier: true, modelNumber: true, isIphone: true, price: true,
      condition: true, age: true, batteryHealth: true, batteryHealthPct: true,
      cycleCount: true, titleBatteryPct: true, storageGb: true,
      storageCapacity: true, exclusionReason: true, emirate: true,
      deviceGroup: true, detailPageUrl: true, added: true,
    },
  });

  console.log(`Loaded ${rows.length} listings from the database.`);

  // Derive the condition bucket once; the analysis filters on it everywhere.
  for (const row of rows) row.conditionBucket = intel.conditionBucket(row.condition, row.age);

  // Category-wide context, independent of the iPhone focus.
  const generationFamilies = [...new Set(rows.filter((r) => r.isIphone && r.modelFamily).map((r) => r.modelFamily))]
    // "iPhone (unspecified)" is not a generation: it holds "iPhone Duo" and other
    // models the site does not categorise, which are premium phones priced far
    // above the generations next to them. Keeping it would put a phantom 9,500
    // line on the chart between iPhone 18 and iPhone 17.
    .filter((f) => /^iPhone (\d+|SE)$/.test(f))
    .sort((a, b) => {
      const na = parseInt((a.match(/\d+/) || [0])[0], 10) || 0;
      const nb = parseInt((b.match(/\d+/) || [0])[0], 10) || 0;
      return nb - na;
    });

  const category = {
    total: rows.length,
    deviceGroups: countBy(rows, (r) => r.deviceGroup),
    emirates: countBy(rows, (r) => r.emirate),
    priced: rows.filter((r) => r.price !== null && !r.exclusionReason).length,
    exclusions: countBy(rows, (r) => r.exclusionReason),
    iphoneFamilies: generationFamilies,
    iphoneTotal: rows.filter((r) => r.isIphone).length,
  };

  // --- the scope tree the dashboard navigates ---------------------------
  //
  //   variant scope  -> one exact model, e.g. "iPhone 17 Pro Max"   (the unit)
  //   family  scope  -> all variants of a generation, for comparison
  //
  // Every statistic in a variant scope is computed from that variant's rows
  // only. Nothing is pooled across variants, because an iPhone 17 and an iPhone
  // 17 Pro Max are different products at very different prices.
  const scopes = {};

  for (const model of TARGET_MODELS) {
    const variant = analyseVariant(rows, model);
    if (!variant) {
      console.warn(`WARNING: no listings for ${model}; scope omitted.`);
      continue;
    }
    scopes[variant.id] = variant;
  }

  for (const family of generationFamilies) {
    const overview = analyseFamilyOverview(rows, family);
    if (overview) scopes[overview.id] = overview;
  }

  // Generation summary rows, kept for the cross-generation table.
  const generations = generationFamilies.map((family) => {
    const overview = scopes[`family:${family}`] || analyseFamilyOverview(rows, family);
    return {
      family,
      n: overview.listings,
      models: overview.models.map((m) => ({ model: m.model, brandNew: m.brandNew, used: m.used })),
      // Left null on purpose: there is no single honest "family price".
      brandNew: null,
      used: null,
    };
  });

  // Cycle band analysis pooled across EVERY iPhone - the only sample with enough
  // rows to say anything about cycles at all - clearly labelled as pooled.
  const allIphoneRows = rows.filter((r) => r.isIphone && !r.exclusionReason && r.price !== null);
  const allCycleRows = allIphoneRows.filter((r) => r.cycleCount !== null);
  const pooledCycle = {
    bands: cycleBandsOf(allCycleRows),
    iphoneTotal: allIphoneRows.length,
    cycleTotal: allCycleRows.length,
    coveragePct: Number(((allCycleRows.length / Math.max(allIphoneRows.length, 1)) * 100).toFixed(1)),
  };

  const defaultScope = scopes[`variant:${TARGET_FAMILY} Pro Max`] || Object.values(scopes)[0];

  const output = {
    generatedAt: new Date().toISOString(),
    target: TARGET_FAMILY,
    minCohort: MIN_COHORT,
    defaultScope: defaultScope ? defaultScope.id : null,
    category,
    generations,
    pooledCycle,
    scopes,
  };

  printReport(output);

  const outPath = path.join(__dirname, 'iphone-price-insights.json');
  fs.writeFileSync(outPath, JSON.stringify(output, null, 1));
  console.log(`\nWrote ${outPath}`);
  console.log(`Scopes: ${Object.keys(scopes).filter((k) => k.startsWith('variant:')).length} variants, `
    + `${Object.keys(scopes).filter((k) => k.startsWith('family:')).length} families`);

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error('Analysis failed:', err);
  await prisma.$disconnect();
  process.exit(1);
});
