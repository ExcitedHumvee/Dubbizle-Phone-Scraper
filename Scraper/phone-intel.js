/**
 * Domain logic for phone listings: model normalisation, condition buckets and
 * the title parsing that recovers facts Dubizzle does not structure.
 *
 * Why this is a separate module
 * -----------------------------
 * Two different consumers need exactly the same rules:
 *   - `scraper.js` writes the derived columns into SQLite
 *   - `analyse-iphone-prices.js` groups and cohorts the same rows
 *
 * If the dashboard and the importer each carried their own copy of "what counts
 * as an iPhone 17 Pro Max", they would silently drift and the published averages
 * would stop matching the stored columns. Everything here is pure (no I/O), so
 * the tests can exercise it directly.
 *
 * A note on what Dubizzle does and does not give us
 * ------------------------------------------------
 * Structured and reliable: brand/category, Model, Storage Capacity, Condition
 * (New / Pre Owned / Refurbished / Scrap), Age (Brand New / 1 Year / ...),
 * battery health as a coarse bucket (Above 85% / Below 85%), warranty.
 *
 * NOT structured: cycle count and the exact battery percentage. Those live only
 * in free-text titles ("100% Battery Health (24 Cycles)", "Open Box, 0 Cycle
 * Count"). They are seller claims, so they are parsed conservatively, recorded
 * with their provenance, and every cohort built from them is labelled as such.
 */

// ---------------------------------------------------------------------------
// Model normalisation
// ---------------------------------------------------------------------------

/** Tier suffixes in the order they must be tested (longest first). */
const IPHONE_TIERS = ['Pro Max', 'Pro', 'Plus', 'Air', 'mini', 'e', 'Ultra'];

/**
 * Normalise a model string to Dubizzle's canonical form.
 *
 * Sellers and the site's own picker disagree endlessly:
 *   "Iphone 17 pro max", "IPHONE 17 PROMAX", "iPhone17 Pro Max 512GB",
 *   "Apple iPhone 17 Pro Max (256GB)"
 * must all become "iPhone 17 Pro Max".
 */
function normaliseModel(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim().replace(/\s+/g, ' ');
  if (!s) return null;

  // Drop trailing capacities that sellers append to the model: "(256GB)", "512 GB".
  s = s.replace(/\s*[\(\[]?\s*\d+\s*(?:gb|tb)\s*[\)\]]?\s*$/i, '').trim();
  if (!s) return null;

  if (/ipad/i.test(s)) return normaliseIpad(s);
  if (/i\s*phone/i.test(s)) return normaliseIphone(s);
  return s;
}

function normaliseIphone(s) {
  // "iPhone 17 Pro Max" / "Iphone17 promax" / "iphone se 2020" / "iPhone SE (2020)".
  // `i\s*phone` also catches the "I Phone 16" spelling sellers use. The year is
  // optional and only meaningful for SE ("iPhone SE (2020)").
  const m = s.match(/\bi\s*phone\s*(\d{1,2})?\s*(pro\s*max|promax|pro|plus|\+|air|mini|se|e)?(?:\s*[\(\[]?\s*(\d{4})\s*[\)\]]?)?/i);
  if (!m) return 'iPhone';

  const number = m[1] ? parseInt(m[1], 10) : null;
  const rawTier = (m[2] || '').toLowerCase().replace(/\s+/g, '');
  const seYear = m[3] ? parseInt(m[3], 10) : null;

  let tier = '';
  if (rawTier === 'promax') tier = 'Pro Max';
  else if (rawTier === 'pro') tier = 'Pro';
  else if (rawTier === 'plus' || rawTier === '+') tier = 'Plus';
  else if (rawTier === 'air') tier = 'Air';
  else if (rawTier === 'mini') tier = 'mini';
  else if (rawTier === 'e') tier = 'e';
  else if (rawTier === 'se') tier = 'SE';

  if (number === null) {
    // "iPhone SE (2020)" / "iPhone SE" / bare "iPhone"
    return seYear ? `iPhone SE (${seYear})` : (tier === 'SE' ? 'iPhone SE' : 'iPhone');
  }

  let unclosed = 0;
  for (const ch of s) {
    if (ch === '(') unclosed++;
    else if (ch === ')') unclosed = Math.max(0, unclosed - 1);
  }
  if (unclosed > 0) s += ')'.repeat(unclosed);

  return `iPhone ${number}${tier ? ` ${tier}` : ''}`;
}

function normaliseIpad(s) {
  const m = s.match(/\bipad\s*(pro|air|mini|plus)?\s*(\d{1,2})?/i);
  if (!m) return 'iPad';
  const kind = m[1] ? m[1].replace(/^./, (c) => c.toUpperCase()) : '';
  const gen = m[2] ? ` ${parseInt(m[2], 10)}` : '';
  return `iPad${kind ? ` ${kind}` : ''}${gen}`.trim();
}

/** The family a model belongs to: "iPhone 17 Pro Max" -> "iPhone 17". */
function modelFamilyOf(model) {
  if (!model) return null;
  const m = String(model).match(/^iPhone\s+(\d{1,2})\b/);
  if (m) return `iPhone ${m[1]}`;
  if (/^iPhone\s+SE/.test(model)) return 'iPhone SE';
  if (/^iPhone\s*$/.test(model)) return 'iPhone (unspecified)';
  if (/^iPad/.test(model)) return model;
  return model;
}

/** The trim within a family: "iPhone 17 Pro Max" -> "Pro Max". */
function modelTierOf(model) {
  if (!model) return null;
  const m = String(model).match(/^iPhone\s+\d{1,2}\s+(.+)$/);
  if (m) return m[1].trim();
  if (/^iPhone\s+SE/.test(model)) return 'SE';
  if (/^iPhone\s*$/.test(model)) return null;
  if (/^iPad/.test(model)) return 'iPad';
  return null;
}

/** "iPhone 17 Pro Max" -> 17; null for SE / unspecified / non-iPhones. */
function modelNumberOf(model) {
  if (!model) return null;
  const m = String(model).match(/^iPhone\s+(\d{1,2})\b/);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Is this listing about a phone/PDA rather than an accessory or another product?
 *
 * Only used to validate the model column when the site's Model picker said
 * "Other" or was blank. We do NOT try to override the site's model: sellers put
 * whatever they like in titles, and a title-derived model would disagree with
 * the category the listing sits in.
 */
const ACCESSORY_MODEL_RE = /\b(case|cover|charger|adapter|cable|screen protector|tempered|headphone|earbud|airpod|gimbal|selfie stick|power ?bank|battery pack|holder|mount)\b/i;

/**
 * Brand from the category path.
 *
 * `classified/mobile-phones-pdas/mobile-phones/apple-iphone` -> Apple
 *
 * The brand slug is the last segment only when the listing sits under a brand
 * subcategory. Accessories live at `.../mobile-phone-pda-accessories/<kind>`
 * (cases-sleeves, chargers, ...), where the last segment is a product kind, not
 * a brand - deriving one from it would invent brands like "Cases Sleeves". So
 * the brand is only taken when the path actually reaches a brand level.
 */
const BRAND_SLUGS = {
  'apple-iphone': 'Apple', 'apple': 'Apple', 'samsung': 'Samsung', 'xiaomi': 'Xiaomi',
  'honor': 'Honor', 'huawei': 'Huawei', 'nokia': 'Nokia', 'oppo': 'OPPO',
  'motorola': 'Motorola', 'vivo': 'Vivo', 'oneplus': 'OnePlus',
  'sony-ericsson': 'Sony Ericsson', 'zte-phones': 'ZTE', 'zte': 'ZTE',
  'blackberry': 'BlackBerry', 'nothing-phone': 'Nothing', 'infinix': 'Infinix',
  'realme': 'Realme', 'tecno': 'Tecno', 'vertu': 'Vertu', 'aquos': 'Aquos',
  'asus': 'Asus', 'lenovo': 'Lenovo', 'google': 'Google', 'google-pixel': 'Google',
};

/** Category segments that are structural, never a brand. */
const NON_BRAND_SEGMENTS = new Set([
  'mobile-phones-pdas', 'mobile-phones', 'pdas', 'mobile-phone-pda-accessories',
  'other', 'tablets', 'accessories',
]);

function brandOf(categoryPath, model, fallback) {
  if (fallback) return fallback;
  if (!categoryPath) return null;

  const parts = String(categoryPath).split('/').filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last || last === 'other') return null;
  if (BRAND_SLUGS[last]) return BRAND_SLUGS[last];
  if (NON_BRAND_SEGMENTS.has(last)) return null;

  // Any brand anywhere in the path (some listings nest deeper).
  for (let i = parts.length - 1; i >= 0; i--) {
    if (BRAND_SLUGS[parts[i]]) return BRAND_SLUGS[parts[i]];
  }

  // A one-segment brand slug we do not know yet: title-case it, but only when
  // the path reaches brand depth (i.e. is not an accessories kind).
  if (parts.includes('mobile-phone-pda-accessories')) return null;
  return last.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Storage "512 GB" / "1 TB" -> 512 / 1024. */
function storageToGb(value) {
  if (!value) return null;
  const s = String(value).trim();
  const m = s.match(/(\d+(?:\.\d+)?)\s*(tb|gb|mb)?/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = (m[2] || 'gb').toLowerCase();
  if (unit === 'tb') return Math.round(n * 1024);
  if (unit === 'mb') return Math.round(n / 1024);
  return Math.round(n);
}

// ---------------------------------------------------------------------------
// Condition
// ---------------------------------------------------------------------------

/**
 * Collapse Dubizzle's condition + age into the one axis the analysis uses.
 *
 * The site's `Condition` is authoritative but coarse, and it disagrees with
 * `Age` in ways sellers exploit: a sealed-but-opened phone is often listed
 * `Condition: New` with `Age: Brand New`, while an unopened one is the same.
 * We keep both columns verbatim and define:
 *
 *   brand_new   Condition New  AND Age Brand New
 *   new_other   Condition New  but an older Age ("1 Year") - open box / activated
 *   used        Condition Pre Owned
 *   refurbished Condition Refurbished
 *   scrap       Condition Scrap
 *   unknown     anything else
 *
 * `brand_new` is therefore deliberately strict: it is the cohort a buyer paying
 * a new-phone price actually cares about. Loosening it to "Condition New" alone
 * would sweep in activated handsets and understate the new price.
 */
function conditionBucket(condition, age) {
  const c = (condition || '').trim().toLowerCase();
  const a = (age || '').trim().toLowerCase();
  if (c === 'scrap') return 'scrap';
  if (c === 'refurbished') return 'refurbished';
  if (c === 'new') return a === 'brand new' ? 'brand_new' : 'new_other';
  if (c === 'pre owned' || c === 'used') return 'used';
  return 'unknown';
}

/** Human label for a bucket, used by the dashboard and the report. */
const CONDITION_LABELS = {
  brand_new: 'Brand new',
  new_other: 'New / open box',
  used: 'Used (pre-owned)',
  refurbished: 'Refurbished',
  scrap: 'Scrap',
  unknown: 'Unspecified',
};

// ---------------------------------------------------------------------------
// Title parsing
// ---------------------------------------------------------------------------

/**
 * Cycle count from a title.
 *
 * Patterns seen in the wild on Dubizzle:
 *   "100% Battery Health (24 Cycles)"
 *   "Open Box, 0 Cycle Count"
 *   "iPhone 18 Pro 256GB TDRA 0Cycle Just Active"
 *   "843 Cycles"
 *   "1 CYCLES 100%"
 *
 * Deliberately strict, because a false positive corrupts the whole cycle axis:
 *   - the word "cycle"/"cycles"/"cycle count" must be present
 *   - the number must sit immediately before it (optionally with a separator)
 *   - the value must be 0-2000 (a phone cannot exceed that; 5000 cycles would
 *     mean the seller meant something else)
 *   - storage capacities ("126 Cycles" vs "128GB") never match because the unit
 *     word is required
 *
 * @returns {{cycles:number, source:string}|null}
 */
function parseCycleCount(title) {
  if (!title) return null;
  const text = String(title);

  // number (optionally "x" separated) followed by "cycle(s)"/"cycle count"
  const patterns = [
    /\b(\d{1,4})\s*[-–]?\s*cycles?\s*(?:count)?\b/i,
    /\bcycles?\s*(?:count)?\s*[:=]?\s*(\d{1,4})\b/i,
    /\b(\d{1,4})\s*cyc\b/i,
  ];

  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    if (!Number.isFinite(n) || n < 0 || n > 2000) continue;
    return { cycles: n, source: 'title' };
  }
  return null;
}

/**
 * Battery health percentage from a title.
 *
 * Dubizzle only stores "Above 85%" / "Below 85%", but sellers routinely state
 * the real figure. Patterns:
 *   "battery health 98%", "98% Battery Health", "Battery 95 %",
 *   "100% Battery", "battery 🔋 95 %", "Battery Health: 100%"
 *
 * A bare "100%" is only accepted when it sits next to a battery-ish word,
 * otherwise "100% original", "10/10 condition" and warranty dates would be
 * parsed as battery health.
 *
 * @returns {number|null} 0-100
 */
function parseBatteryHealth(title) {
  if (!title) return null;
  const text = String(title);

  const patterns = [
    /(?:battery|batt|batre|bh|health)[^%\d]{0,20}(\d{2,3})\s*%/i,
    /(\d{2,3})\s*%[^%\d]{0,20}(?:battery|batt|battery\s*health|health|bh)/i,
  ];

  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    if (!Number.isFinite(n) || n < 40 || n > 100) continue;
    return n;
  }
  return null;
}

/**
 * Is this listing a phone at all?
 *
 * The category tree mixes phones, tablets and accessories. Accessories are
 * excluded from price analysis (a case is not a phone) but still stored, and
 * `deviceGroup` records why.
 */
function deviceGroupOf(categoryPath) {
  if (!categoryPath) return 'other';

  // Segment-aware, not substring-based: the category root is
  // "classified/mobile-phones-pdas", which CONTAINS "/mobile-phones" as a prefix
  // of its own name. A naive `includes('/mobile-phones')` therefore swallowed
  // every tablet into the phones group (measured: pdas reported 0 of 1,990).
  // The top-level group is the segment immediately after the category root.
  const segments = String(categoryPath).toLowerCase().split('/').filter(Boolean);
  const rootAt = segments.lastIndexOf('mobile-phones-pdas');
  const group = rootAt !== -1 ? segments[rootAt + 1] : null;

  if (group === 'mobile-phone-pda-accessories') return 'accessories';
  if (group === 'mobile-phones') return 'mobile-phones';
  if (group === 'pdas') return 'pdas';
  return 'other';
}

/** Derive every analysis column from one normalised record. */
function derive(raw) {
  const model = normaliseModel(raw.model);
  const iphone = /^iPhone\b/.test(model || '');
  const cycle = parseCycleCount(raw.title);
  const titlePct = parseBatteryHealth(raw.title);
  const bucket = conditionBucket(raw.condition, raw.age);

  return {
    model,
    modelFamily: modelFamilyOf(model),
    exclusionReason: detectExclusion(raw.title),
    modelTier: modelTierOf(model),
    modelNumber: modelNumberOf(model),
    isIphone: iphone,
    isOtherModel: (raw.model || '').trim().toLowerCase() === 'other' || model === 'Other',
    conditionBucket: bucket,
    cycleCount: cycle ? cycle.cycles : null,
    cycleCountSource: cycle ? cycle.source : null,
    titleBatteryPct: titlePct,
    storageGb: storageToGb(raw.storageCapacity),
    brand: raw.brand || brandOf(raw.categoryPath, model, null),
    deviceGroup: deviceGroupOf(raw.categoryPath),
  };
}

module.exports = {
  IPHONE_TIERS,
  CONDITION_LABELS,
  normaliseModel,
  normaliseIphone,
  modelFamilyOf,
  modelTierOf,
  modelNumberOf,
  brandOf,
  storageToGb,
  conditionBucket,
  parseCycleCount,
  parseBatteryHealth,
  deviceGroupOf,
  detectExclusion,
  priceFences,
  quantile,
  derive,
};

// ---------------------------------------------------------------------------
// Listing quality
// ---------------------------------------------------------------------------

/**
 * Listings that must not enter a price sample.
 *
 * The category is a marketplace, so it contains things that are not a saleable
 * phone at the stated price. Measured on a live scrape of iPhone 17 listings,
 * the cheapest 25 were almost all one of these, and leaving them in drags the
 * mean down by thousands of dirhams:
 *
 *   "Apple iPhone 17 Pro Max Master Copy"            -> counterfeit
 *   "White iPhone 17 pro max lookalike"              -> counterfeit
 *   "Original empty iPhone 17 Pro Max box, AED 60"   -> box only
 *   "iPhone 17 Pro Max - for parts, screen broken"   -> parts
 *
 * Each rule is deliberately narrow. A false positive silently removes a real
 * phone from the sample, which is worse than letting one odd listing through
 * (the robust price fences in analyse-iphone-prices.js catch the stragglers).
 *
 * @param {string} title
 * @returns {string|null} reason code, or null when the listing looks legitimate
 */
function detectExclusion(title) {
  if (!title) return null;
  const t = String(title).toLowerCase();

  // Counterfeits. "Copy" alone is too loose (receipts, "copy of invoice"), so it
  // only counts with an explicit qualifier.
  if (/\b(master\s*-?\s*copy|mastercopy|look\s*-?\s*alike|1\s*:\s*1\s*(?:copy|clone)|replica|clone)\b/.test(t)) {
    return 'counterfeit';
  }
  if (/\b(copy)\b/.test(t) && /\b(iphone|apple)\b/.test(t)) return 'counterfeit';

  // Box / packaging only. Requires the box to be the *subject*, not just
  // mentioned ("with box" is normal and must not match).
  if (/\bempty\b/.test(t) && /\bbox\b/.test(t)) return 'box_only';
  if (/\b(just|only)\s+(the\s+)?empty\b/.test(t)) return 'box_only';
  if (/\b(box|packaging)\s+only\b/.test(t)) return 'box_only';
  if (/\bonly\s+(the\s+)?(box|packaging)\b/.test(t)) return 'box_only';
  if (/\bjust\s+(the\s+)?(box|packaging)\b/.test(t)) return 'box_only';

  // Sold for parts / not a working device.
  if (/\b(for\s+parts?|spare\s+parts?|parts\s+only|not\s+working|does\s*n[o']?t\s+work|dead\s+on\s+arrival)\b/.test(t)) {
    return 'parts_only';
  }

  return null;
}

/**
 * Robust price fences for one cohort (same model + storage + condition).
 *
 * Uses the median and the median absolute deviation rather than min/max, because
 * a handful of outliers is exactly what this is defending against. Returns null
 * when the cohort is too small to have a defensible centre - the caller then
 * widens to a broader cohort instead of guessing.
 *
 * @param {number[]} prices
 * @param {{minSamples?:number, k?:number, floorRatio?:number, ceilRatio?:number}} [opts]
 * @returns {{median:number, lo:number, hi:number} | null}
 */
function priceFences(prices, opts = {}) {
  const minSamples = opts.minSamples || 5;
  const k = opts.k || 3;
  const clean = prices.filter((p) => typeof p === 'number' && Number.isFinite(p) && p > 0);
  if (clean.length < minSamples) return null;

  const median = quantile(clean, 0.5);
  const deviations = clean.map((p) => Math.abs(p - median));
  const mad = quantile(deviations, 0.5) || 0;

  // A cohort whose prices barely vary has a tiny MAD; a MAD-sized fence would
  // then reject legitimate listings, so never fence tighter than a ratio band.
  const floorRatio = opts.floorRatio || 0.5;
  const ceilRatio = opts.ceilRatio || 2.0;
  const spread = Math.max(k * 1.4826 * mad, 1);

  return {
    median,
    lo: Math.min(median - spread, median * floorRatio),
    hi: Math.max(median + spread, median * ceilRatio),
  };
}

/** Linear-interpolated quantile of an unsorted array (0..1). */
function quantile(values, q) {
  const s = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return null;
  if (s.length === 1) return s[0];
  const pos = (s.length - 1) * Math.min(Math.max(q, 0), 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
