/**
 * Maps an Algolia `classified.com` hit to the exact record shape that
 * `save-to-db.js` and `export-phones-from-db.js` understand.
 *
 * The output is deliberately flat and pre-derived: every column the dashboard
 * or the price analysis needs is computed here, once, at scrape time (see
 * phone-intel.js). That keeps SQL simple and means the published page and the
 * stored rows can never disagree about what an "iPhone 17 Pro Max" is.
 *
 * Field shapes to expect from this index (established against live data):
 *   name / absolute_url / location_list / places / neighbourhood  - localised objects
 *   details                        - { "<Label>": { en: { label, value }, slug, ... } }
 *   tag_slugs_v2                   - { model: ["iphone-17-pro-max"], condition: [...] }
 *   price                          - a number (float) or a { value } wrapper
 *   added / created_at / last_updated_at - epoch SECONDS
 *
 * Note there is NO `details_v2` on classified hits (unlike motors), so the
 * `details` map is the only structured spec source.
 */

const intel = require('./phone-intel');

/**
 * Build a lookup over `details`, indexed by both the English label and the slug.
 *
 * Most values are scalars; some (Accompaniments) are arrays; some are numbers
 * (Price, Camera resolution, Battery Capacity as "99%").
 */
function buildSpecLookup(hit) {
  const map = new Map();
  const put = (key, value) => {
    if (key === undefined || key === null || key === '') return;
    const k = String(key).trim().toLowerCase();
    if (map.has(k)) return;
    map.set(k, value);
  };

  if (hit.details && typeof hit.details === 'object') {
    for (const [label, def] of Object.entries(hit.details)) {
      if (!def || typeof def !== 'object') continue;
      const en = def.en && typeof def.en === 'object' ? def.en : null;
      let value = en && en.value !== undefined ? en.value : def.value;
      if (value === undefined || value === null) continue;
      // Localised value objects can nest one level ({ value: { en: ... } }).
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        if (value.en !== undefined) value = value.en;
        else if (value.value !== undefined) value = value.value;
        else continue;
      }
      put(label, value);
      if (def.slug) put(def.slug, value);
    }
  }

  return {
    get(...keys) {
      for (const key of keys) {
        const v = map.get(String(key).trim().toLowerCase());
        if (v !== undefined && v !== null && v !== '') return v;
      }
      return null;
    },
  };
}

function toInt(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'boolean') return null;
  if (typeof value === 'object') {
    for (const k of ['en', 'value', 'raw', 'name']) {
      if (value[k] !== undefined && value[k] !== value) return toInt(value[k]);
    }
    return null;
  }
  const m = String(value).match(/-?\d+/);
  return m ? parseInt(m[0], 10) : null;
}

function toBool(value) {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return null;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(s)) return true;
  if (['false', '0', 'no', 'n'].includes(s)) return false;
  return null;
}

/** Coerce to String or null; unwraps localised / { id, name } shapes. */
function toStringOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(toStringOrNull).filter(Boolean);
    return parts.length ? parts.join(', ') : null;
  }
  if (typeof value === 'object') {
    for (const key of ['en', 'value', 'raw', 'name', 'label']) {
      if (value[key] !== undefined && value[key] !== value) {
        const s = toStringOrNull(value[key]);
        if (s) return s;
      }
    }
    return null;
  }
  return null;
}

function parsePrice(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (value && typeof value === 'object') {
    if (typeof value.raw === 'number') return Math.trunc(value.raw);
    if (value.value && typeof value.value.raw === 'number') return Math.trunc(value.value.raw);
    return toInt(value.value !== undefined ? value.value : value.en);
  }
  return toInt(value);
}

function epochToIso(seconds) {
  const n = toInt(seconds);
  if (!n || n <= 0) return null;
  const d = new Date(n * 1000);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** seller_account_type codes used by the classifieds site. */
const SELLER_TYPES = {
  IN: 'Owner',        // individual
  VB: 'Business',     // verified business
  BR: 'Business',
  DL: 'Dealer',
  AG: 'Agent',
};

/**
 * Where the listing sits, as a full category path.
 * `category_v2.slug_paths` is ordered root -> leaf, so the last element is the
 * most specific (".../mobile-phones/apple-iphone").
 */
function categoryPathOf(hit) {
  const paths = hit.category_v2 && hit.category_v2.slug_paths;
  if (Array.isArray(paths) && paths.length) return String(paths[paths.length - 1]);
  const slug = hit.category && hit.category.slug;
  if (Array.isArray(slug) && slug.length) {
    return ['classified', ...slug].join('/');
  }
  return null;
}

/**
 * Canonical emirate name.
 *
 * The index stores the same place under two spellings - `site.en` gives "Ras Al
 * Khaimah" while `location_list` gives "Ras al Khaimah", and "Umm Al Quwain" vs
 * "Umm al Quwain" - so without this every emirate appears twice in a group-by.
 */
const EMIRATE_ALIASES = {
  'dubai': 'Dubai',
  'abu dhabi': 'Abu Dhabi',
  'abudhabi': 'Abu Dhabi',
  'sharjah': 'Sharjah',
  'ajman': 'Ajman',
  'al ain': 'Al Ain',
  'alain': 'Al Ain',
  'ras al khaimah': 'Ras Al Khaimah',
  'ras alkhaimah': 'Ras Al Khaimah',
  'rak': 'Ras Al Khaimah',
  'fujairah': 'Fujairah',
  'umm al quwain': 'Umm Al Quwain',
  'umm al-quwain': 'Umm Al Quwain',
  'uaq': 'Umm Al Quwain',
  'umm al qaiwain': 'Umm Al Quwain',
};

function normaliseEmirate(value) {
  if (!value) return null;
  const key = String(value).trim().toLowerCase().replace(/\s+/g, ' ');
  return EMIRATE_ALIASES[key] || String(value).trim();
}

/** "Dubai" / "Abu Dhabi" / ... from `site`, else location_list. */
function emirateOf(hit) {
  const site = hit.site && (hit.site.en || hit.site);
  if (typeof site === 'string' && site.trim()) return site.trim();
  const locs = hit.location_list && hit.location_list.en;
  if (Array.isArray(locs) && locs.length > 1) return String(locs[1]);
  const places = hit.places && hit.places.en;
  if (Array.isArray(places) && places.length > 1) return String(places[1]);
  return null;
}

/**
 * "Al Quoz, Dubai" - the same presentation the site's cards use.
 * location_list is ["UAE", emirate, area, building, ...]; the useful pair is the
 * area and the emirate.
 */
function locationOf(hit) {
  const locs = (hit.location_list && hit.location_list.en) ||
    (hit.places && hit.places.en) || [];
  const parts = Array.isArray(locs) ? locs.filter(Boolean).map(String) : [];
  if (parts.length >= 3) return `${parts[2]}, ${parts[1]}`;
  if (parts.length === 2) return parts[1];
  return parts.join(', ') || null;
}

function neighbourhoodOf(hit) {
  const n = hit.neighbourhood && (hit.neighbourhood.en || hit.neighbourhood);
  if (Array.isArray(n)) return n.filter(Boolean).slice(-1)[0] || null;
  if (n && typeof n === 'object') return toStringOrNull(n.en !== undefined ? n.en : n);
  return toStringOrNull(n);
}

/**
 * @param {object} hit an Algolia hit from the `classified.com` index
 * @returns {object|null} phone record (null when the hit has no usable id)
 */
function mapHit(hit) {
  if (!hit || !hit.uuid) return null;

  const spec = buildSpecLookup(hit);
  const categoryPath = categoryPathOf(hit);

  const title = toStringOrNull(hit.name && (hit.name.en || hit.name));
  const siteModel = toStringOrNull(spec.get('Model', 'model'));
  const condition = toStringOrNull(spec.get('Condition', 'condition'));
  const age = toStringOrNull(spec.get('Age', 'age'));
  const storage = toStringOrNull(spec.get('Storage Capacity', 'storage_capacity'));

  // Titles are the only place cycle counts appear; phone-intel parses them
  // conservatively (see parseCycleCount for the guards).
  const derived = intel.derive({
    model: siteModel,
    title,
    brand: null,
    categoryPath,
    condition,
    age,
    storageCapacity: storage,
  });

  const absolute = hit.absolute_url && (hit.absolute_url.en || hit.absolute_url);
  const photos = hit.photo_thumbnails || [];
  const photo = hit.photo && (hit.photo.en || hit.photo);
  const sellerCode = hit.seller_account_type;

  return {
    listingId: hit.uuid,
    detailPageUrl: toStringOrNull(absolute || hit.permalink),

    // identity
    title,
    brand: derived.brand,
    model: derived.model,
    modelFamily: derived.modelFamily,
    modelTier: derived.modelTier,
    modelNumber: derived.modelNumber,
    isIphone: derived.isIphone,
    isOtherModel: derived.isOtherModel,

    // commercial
    price: parsePrice(hit.price),
    isNegotiable: toBool(spec.get('Negotiable', 'negotiable')) || false,
    priceType: toInt(hit.price_type),
    isPremium: toBool(hit.is_premium),
    isPromoted: toBool(hit.promoted),

    // condition (the analysis axis)
    condition,
    age,
    batteryHealth: toStringOrNull(spec.get('Percentage Of Battery Health', 'percentage_of_battery_health')),
    batteryHealthPct: derived.titleBatteryPct,
    cycleCount: derived.cycleCount,
    cycleCountSource: derived.cycleCountSource,
    exclusionReason: derived.exclusionReason,
    titleBatteryPct: derived.titleBatteryPct,
    warranty: toStringOrNull(spec.get('Warranty', 'warranty')),
    damages: toStringOrNull(spec.get('Damages On Device', 'damages_on_device')),
    carrierLock: toStringOrNull(spec.get('Carrier Lock', 'carrier_lock')),
    version: toStringOrNull(spec.get('Version', 'version')),

    // hardware
    storageCapacity: storage,
    storageGb: derived.storageGb,
    ram: toStringOrNull(spec.get('Memory (RAM)', 'memory_ram')),
    color: toStringOrNull(spec.get('Color', 'color')),
    screenSize: toStringOrNull(spec.get('Screen Size', 'screen_size')),
    formFactor: toStringOrNull(spec.get('Form factor', 'form_factor')),
    cameraResolution: toStringOrNull(spec.get('Camera resolution', 'camera_resolution')),
    batteryCapacity: toStringOrNull(spec.get('Battery Capacity', 'battery_capacity')),
    accompaniments: toStringOrNull(spec.get('Accompaniments', 'accompaniments')),

    // seller & place
    sellerType: sellerCode ? (SELLER_TYPES[sellerCode] || toStringOrNull(sellerCode)) : null,
    isVerifiedUser: toBool(hit.is_verified_user),
    isVerifiedBusiness: toBool(hit.is_verified_business),
    location: locationOf(hit),
    neighbourhood: neighbourhoodOf(hit),
    emirate: normaliseEmirate(emirateOf(hit)),
    categoryPath,
    deviceGroup: derived.deviceGroup,

    thumbnailUrl: toStringOrNull(photos.length ? photos[0] : photo),
    photosCount: toInt(hit.photos_count),

    // `created_at` is when the Dubizzle *account* was created; `added` is when
    // the listing was posted (see README).
    createdAt: epochToIso(hit.created_at),
    added: epochToIso(hit.added),
  };
}

module.exports = {
  mapHit,
  buildSpecLookup,
  categoryPathOf,
  emirateOf,
  normaliseEmirate,
  locationOf,
  neighbourhoodOf,
  toInt,
  toBool,
  toStringOrNull,
  parsePrice,
  epochToIso,
  SELLER_TYPES,
};
