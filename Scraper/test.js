/**
 * Tests for the phone pipeline.
 *
 *   node Scraper/test.js           # unit tests + a live Algolia smoke test
 *   node Scraper/test.js --offline # unit tests only, no network
 *
 * The unit tests cover the parts that silently corrupt data when they are wrong:
 * model normalisation, condition bucketing, cycle/battery parsing, counterfiet
 * detection, and the robust price statistics. The live test only asserts that the
 * index answers and the mapper produces schema-shaped rows - it deliberately does
 * not pin counts, which change whenever someone lists a phone.
 */

const assert = require('assert');
const intel = require('./phone-intel');
const mapper = require('./phone-mapper');
const embed = require('./phone-data-embed');

const offline = process.argv.includes('--offline');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${err.message}`);
  }
}

function eq(actual, expected, label) {
  assert.deepStrictEqual(actual, expected, `${label || 'value'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ---------------------------------------------------------------------------
console.log('\nmodel normalisation');
// ---------------------------------------------------------------------------
test('canonicalises seller spellings', () => {
  eq(intel.normaliseModel('Iphone 17 pro max 512gb'), 'iPhone 17 Pro Max');
  eq(intel.normaliseModel('IPHONE 17 PROMAX'), 'iPhone 17 Pro Max');
  eq(intel.normaliseModel('Apple iPhone 17 Pro Max (256GB)'), 'iPhone 17 Pro Max');
  eq(intel.normaliseModel('iPhone17 Pro Max'), 'iPhone 17 Pro Max');
  eq(intel.normaliseModel('iphone 17 pro'), 'iPhone 17 Pro');
  eq(intel.normaliseModel('iPhone 12 mini'), 'iPhone 12 mini');
  eq(intel.normaliseModel('I Phone 16'), 'iPhone 16');
});

test('keeps SE year and handles bare iPhone', () => {
  eq(intel.normaliseModel('iPhone SE (2020)'), 'iPhone SE (2020)');
  eq(intel.normaliseModel('iPhone'), 'iPhone');
  eq(intel.normaliseModel(''), null);
  eq(intel.normaliseModel(null), null);
});

test('leaves non-Apple models alone', () => {
  eq(intel.normaliseModel('Samsung Galaxy Z Fold 8'), 'Samsung Galaxy Z Fold 8');
  eq(intel.derive({ model: 'Samsung Galaxy Z Fold 8', title: '' }).isIphone, false);
});

test('derives family / tier / number', () => {
  const d = intel.derive({ model: 'iPhone 17 Pro Max', title: '' });
  eq(d.modelFamily, 'iPhone 17');
  eq(d.modelTier, 'Pro Max');
  eq(d.modelNumber, 17);
  eq(d.isIphone, true);
});

// ---------------------------------------------------------------------------
console.log('\ncondition bucketing');
// ---------------------------------------------------------------------------
test('brand new requires New AND Brand New', () => {
  eq(intel.conditionBucket('New', 'Brand New'), 'brand_new');
  eq(intel.conditionBucket('New', '1 Year'), 'new_other');
  eq(intel.conditionBucket('Pre Owned', '2 Years'), 'used');
  eq(intel.conditionBucket('Refurbished', '1 Year'), 'refurbished');
  eq(intel.conditionBucket('Scrap', 'More Than 3 Years'), 'scrap');
  eq(intel.conditionBucket(null, null), 'unknown');
});

// ---------------------------------------------------------------------------
console.log('\ncycle count parsing');
// ---------------------------------------------------------------------------
test('reads the forms sellers actually write', () => {
  eq(intel.parseCycleCount('100% Battery Health (24 Cycles)').cycles, 24);
  eq(intel.parseCycleCount('Open Box, 0 Cycle Count').cycles, 0);
  eq(intel.parseCycleCount('iPhone 18 Pro 256GB TDRA 0Cycle Just Active').cycles, 0);
  eq(intel.parseCycleCount('with 91% Battery Health, 843 Cycles').cycles, 843);
  eq(intel.parseCycleCount('54Cycle Count 256GB').cycles, 54);
  eq(intel.parseCycleCount('Cycle count: 12').cycles, 12);
});

test('does not invent a cycle count', () => {
  eq(intel.parseCycleCount('iPhone 17 Pro Max 256GB'), null);
  eq(intel.parseCycleCount('128GB no cycles mentioned'), null);
  eq(intel.parseCycleCount('9999 cycles'), null, 'out of plausible range');
  eq(intel.parseCycleCount(''), null);
  eq(intel.parseCycleCount(null), null);
});

// ---------------------------------------------------------------------------
console.log('\nbattery health parsing');
// ---------------------------------------------------------------------------
test('reads stated battery percentages', () => {
  eq(intel.parseBatteryHealth('battery 99% - warranty'), 99);
  eq(intel.parseBatteryHealth('100% Battery Health'), 100);
  eq(intel.parseBatteryHealth('Battery Health 97%'), 97);
  eq(intel.parseBatteryHealth('Battery Health: 100%'), 100);
  eq(intel.parseBatteryHealth('warranty till 2027, 98% bh'), 98);
});

test('does not mistake other percentages for battery health', () => {
  eq(intel.parseBatteryHealth('100% original box'), null);
  eq(intel.parseBatteryHealth('10/10 condition, 100%'), null);
  eq(intel.parseBatteryHealth('128GB 100%'), null);
});

// ---------------------------------------------------------------------------
console.log('\ncounterfeit / junk detection');
// ---------------------------------------------------------------------------
test('flags counterfeits, boxes and parts phones', () => {
  eq(intel.detectExclusion('Apple iPhone 17 Pro Max Master Copy'), 'counterfeit');
  eq(intel.detectExclusion('White iPhone 17 pro max lookalike - Good Condition'), 'counterfeit');
  eq(intel.detectExclusion('iPhone 17 pro clone'), 'counterfeit');
  eq(intel.detectExclusion('Original empty iPhone 17 Pro Max box, price is 60 AED.'), 'box_only');
  eq(intel.detectExclusion('Box only, no phone'), 'box_only');
  eq(intel.detectExclusion('iPhone 17 Pro Max - for parts, screen broken'), 'parts_only');
});

test('does not flag legitimate listings', () => {
  eq(intel.detectExclusion('Apple iPhone 17 Pro Max 256GB'), null);
  eq(intel.detectExclusion('iPhone 17 Pro Max 256GB with box'), null);
  eq(intel.detectExclusion('Brand new sealed with box and charger'), null);
  eq(intel.detectExclusion('100% original with original box'), null);
  eq(intel.detectExclusion('copy of invoice'), null);
});

// ---------------------------------------------------------------------------
console.log('\nstorage and brand');
// ---------------------------------------------------------------------------
test('converts storage to GB', () => {
  eq(intel.storageToGb('256 GB'), 256);
  eq(intel.storageToGb('1 TB'), 1024);
  eq(intel.storageToGb('2TB'), 2048);
  eq(intel.storageToGb('Other'), null);
  eq(intel.storageToGb(null), null);
});

test('derives brand without inventing one for accessories', () => {
  eq(intel.brandOf('classified/mobile-phones-pdas/mobile-phones/apple-iphone'), 'Apple');
  eq(intel.brandOf('classified/mobile-phones-pdas/pdas/apple'), 'Apple');
  eq(intel.brandOf('classified/mobile-phones-pdas/mobile-phone-pda-accessories/cases-sleeves'), null);
  eq(intel.brandOf('classified/mobile-phones-pdas/mobile-phones/other'), null);
});

test('groups devices by the segment after the category root', () => {
  eq(intel.deviceGroupOf('classified/mobile-phones-pdas/mobile-phones/apple-iphone'), 'mobile-phones');
  eq(intel.deviceGroupOf('classified/mobile-phones-pdas/pdas/apple'), 'pdas');
  eq(intel.deviceGroupOf('classified/mobile-phones-pdas/mobile-phone-pda-accessories/cases-sleeves'), 'accessories');
  eq(intel.deviceGroupOf('classified/mobile-phones-pdas/other'), 'other');
});

// ---------------------------------------------------------------------------
console.log('\nrobust statistics');
// ---------------------------------------------------------------------------
test('quantile interpolates', () => {
  eq(intel.quantile([1, 2, 3, 4, 5], 0.5), 3);
  eq(intel.quantile([1, 2, 3, 4], 0.5), 2.5);
  eq(intel.quantile([], 0.5), null);
});

test('price fences reject outliers but keep the real spread', () => {
  // A tight cohort: 4000 +/- small noise, plus one AED 500 "master copy".
  const prices = [3800, 3900, 3950, 4000, 4000, 4050, 4100, 4200, 500];
  const fences = intel.priceFences(prices, { minSamples: 5 });
  assert.ok(fences, 'fences should be computed');
  assert.ok(!(500 >= fences.lo && 500 <= fences.hi), 'the counterfeit should fall outside the fence');
  assert.ok(4200 >= fences.lo && 4200 <= fences.hi, 'a genuinely high listing should stay inside the fence');
});

test('price fences refuse to guess on tiny samples', () => {
  eq(intel.priceFences([1000, 2000], { minSamples: 5 }), null);
});

// ---------------------------------------------------------------------------
console.log('\nmapper');
// ---------------------------------------------------------------------------
const FIXTURE = {
  uuid: 'abc123',
  name: { en: 'iPhone 17 Pro Max 256GB (18 cycles)', ar: 'x' },
  absolute_url: { en: 'https://dubai.dubizzle.com/x/' },
  price: 4250.0,
  price_type: 1,
  is_premium: true,
  promoted: false,
  is_verified_user: true,
  is_verified_business: false,
  seller_account_type: 'IN',
  category_v2: {
    slug_paths: [
      'classified',
      'classified/mobile-phones-pdas',
      'classified/mobile-phones-pdas/mobile-phones',
      'classified/mobile-phones-pdas/mobile-phones/apple-iphone',
    ],
  },
  details: {
    Model: { en: { label: 'Model', value: 'iPhone 17 Pro Max' }, slug: 'model' },
    Condition: { en: { label: 'Condition', value: 'New' }, slug: 'condition' },
    Age: { en: { label: 'Age', value: 'Brand New' }, slug: 'age' },
    'Storage Capacity': { en: { label: 'Storage Capacity', value: '256 GB' }, slug: 'storage_capacity' },
    'Percentage Of Battery Health': { en: { label: 'P', value: 'Above 85%' }, slug: 'percentage_of_battery_health' },
    Accompaniments: { en: { value: ['Box', 'Charger'] }, slug: 'accompaniments' },
  },
  location_list: { en: ['UAE', 'Dubai', 'Dubai Marina'] },
  neighbourhood: { en: 'Dubai Marina' },
  site: { en: 'Dubai' },
  photos_count: 4,
  photo_thumbnails: ['https://img/1.jpg'],
  created_at: 1796000000,
  added: 1796000100,
};

test('maps a hit to the record shape', () => {
  const r = mapper.mapHit(FIXTURE);
  eq(r.listingId, 'abc123');
  eq(r.model, 'iPhone 17 Pro Max');
  eq(r.modelFamily, 'iPhone 17');
  eq(r.condition, 'New');
  eq(r.age, 'Brand New');
  eq(r.storageGb, 256);
  eq(r.price, 4250);
  eq(r.cycleCount, 18, 'parsed from the title');
  eq(r.deviceGroup, 'mobile-phones');
  eq(r.brand, 'Apple');
  eq(r.emirate, 'Dubai');
  eq(r.location, 'Dubai Marina, Dubai');
  eq(r.accompaniments, 'Box, Charger');
  eq(r.isIphone, true);
});

test('rejects hits with no id', () => {
  eq(mapper.mapHit({ name: { en: 'x' } }), null);
  eq(mapper.mapHit(null), null);
});

test('normalises emirate spelling so group-bys do not split', () => {
  eq(mapper.normaliseEmirate('Ras al Khaimah'), 'Ras Al Khaimah');
  eq(mapper.normaliseEmirate('Ras Al Khaimah'), 'Ras Al Khaimah');
  eq(mapper.normaliseEmirate('Umm al Quwain'), 'Umm Al Quwain');
});

// ---------------------------------------------------------------------------
console.log('\nembedding helpers');
// ---------------------------------------------------------------------------
test('data blocks round-trip by index, never by regex', () => {
  const html = '<html><body><p>hi</p></body></html>';
  const b64 = embed.compressStringToBase64(JSON.stringify({ a: 1 }));
  const withBlock = embed.setDataBlock(html, b64, 'phone-data');
  assert.ok(withBlock.includes('id="phone-data"'));
  eq(embed.readDataBlock(withBlock, 'phone-data'), b64);
  // replace, don't duplicate
  const b64b = embed.compressStringToBase64(JSON.stringify({ a: 2 }));
  const replaced = embed.setDataBlock(withBlock, b64b, 'phone-data');
  eq(embed.readDataBlock(replaced, 'phone-data'), b64b);
  eq(replaced.split('id="phone-data"').length - 1, 1, 'exactly one block');
  eq(embed.decompressPageData(replaced, 'phone-data'), { a: 2 });
});

/**
 * The real position of the closing body tag.
 *
 * `indexOf` is not usable here: the dashboard's own JS comments legitimately
 * mention the tag, and those mentions are indistinguishable from markup to a
 * naive scan. The genuine one is the last occurrence in the document.
 */
function realBodyClose(html) {
  return html.lastIndexOf('</body>');
}

test('data block goes inside the body, not after it', () => {
  // Regression: a <script> placed after the closing body tag is parsed and
  // executed but is NOT in the document tree, so getElementById() cannot find it
  // - the page then sits on "data block not found" with the payload present.
  const html = '<html><body><p>hi</p></body></html>';
  const withBlock = embed.setDataBlock(html, embed.compressStringToBase64('{}'), 'phone-data');
  assert.ok(withBlock.indexOf('id="phone-data"') < realBodyClose(withBlock),
    'the block must sit inside the body');
});

test('a second block also lands inside the body', () => {
  // Regression: anchoring on the last body tag moved the second block outside
  // once the first had been appended.
  const html = '<html><body><p>hi</p></body></html>';
  const a = embed.setDataBlock(html, embed.compressStringToBase64('{}'), 'phone-data');
  const b = embed.setDataBlock(a, embed.compressStringToBase64('[]'), 'insight-data');
  const bodyClose = realBodyClose(b);
  assert.ok(b.indexOf('id="phone-data"') < bodyClose, 'phone block inside the body');
  assert.ok(b.indexOf('id="insight-data"') < bodyClose, 'insight block inside the body');
});

test('the insert anchor is not confused by a comment naming the body tag', () => {
  // Regression: the first version matched a tag inside a JS comment and cut the
  // dashboard script in half. The template marker must win.
  const html = '<html><body><script>// mention of </body> in a comment</script>'
    + embed.DATA_MARKER + '</body></html>';
  const out = embed.setDataBlock(html, embed.compressStringToBase64('{}'), 'phone-data');
  assert.ok(out.indexOf('id="phone-data"') > out.indexOf('mention of'), 'must not insert inside the comment');
  assert.ok(out.indexOf('id="phone-data"') < realBodyClose(out), 'inside the body');
  assert.ok(out.includes('mention of </body>'), 'the comment must survive untouched');
});

// ---------------------------------------------------------------------------
console.log('\nanalysis scopes (per-variant separation)');
// ---------------------------------------------------------------------------
const insightPath = require('path').join(__dirname, '..', 'iphone-price-insights.json');
if (require('fs').existsSync(insightPath)) {
  const insight = JSON.parse(require('fs').readFileSync(insightPath, 'utf-8'));

  test('every variant is its own scope', () => {
    const variants = Object.keys(insight.scopes).filter((k) => k.startsWith('variant:'));
    assert.ok(variants.length >= 4, `expected several variant scopes, got ${variants.length}`);
    for (const key of variants) {
      eq(insight.scopes[key].scopeType, 'variant', key);
      eq(insight.scopes[key].id, key, 'scope id must match its key');
    }
  });

  test('17 / 17 Air / 17 Pro / 17 Pro Max are NOT pooled into one price', () => {
    // The exact regression this whole restructure exists for: if these collapse
    // to one number, the dashboard is lying about what a phone costs.
    const names = ['iPhone 17', 'iPhone 17 Air', 'iPhone 17 Pro', 'iPhone 17 Pro Max'];
    const medians = names.map((n) => {
      const scope = insight.scopes[`variant:${n}`];
      assert.ok(scope, `missing scope for ${n}`);
      return scope.headline.brandNew ? scope.headline.brandNew.median : null;
    });
    const distinct = new Set(medians.filter((m) => m !== null));
    eq(distinct.size, medians.filter((m) => m !== null).length,
      `variants must have distinct new prices, got ${JSON.stringify(medians)}`);
  });

  test('family scopes never publish a pooled family price', () => {
    const families = Object.keys(insight.scopes).filter((k) => k.startsWith('family:'));
    assert.ok(families.length > 0, 'expected family scopes');
    for (const key of families) {
      const f = insight.scopes[key];
      eq(f.brandNew, undefined, `${key} must not carry a pooled brandNew figure`);
      eq(f.used, undefined, `${key} must not carry a pooled used figure`);
      eq(f.scopeType, 'family', key);
    }
  });

  test('the default scope is a single variant, not a family', () => {
    assert.ok(insight.defaultScope, 'defaultScope must be set');
    eq(insight.scopes[insight.defaultScope].scopeType, 'variant', 'default must be a variant');
  });

  test('every scope statistic comes from that scope only', () => {
    // A scope's usable listing count can never exceed the category total, and the
    // variant counts must sum to no more than their family.
    for (const [key, sc] of Object.entries(insight.scopes)) {
      if (sc.scopeType !== 'variant') continue;
      assert.ok(sc.listings <= insight.category.total, `${key} exceeds category total`);
      const family = insight.scopes[`family:${sc.headline.family}`];
      if (family) {
        assert.ok(sc.listings <= family.listings,
          `${key} (${sc.listings}) cannot exceed its family (${family.listings})`);
      }
    }
  });

  test('per-variant cycle and battery figures exist (not only family-wide)', () => {
    const proMax = insight.scopes['variant:iPhone 17 Pro Max'];
    assert.ok(proMax, 'Pro Max scope required for this test');
    assert.ok(Array.isArray(proMax.cycleBands) && proMax.cycleBands.length,
      'a variant must carry its own cycle bands');
    assert.ok(Array.isArray(proMax.batteryBuckets) && proMax.batteryBuckets.length,
      'a variant must carry its own battery buckets');
    // The family-wide arrays of the old shape must be gone.
    eq(proMax.familyCycleBands, undefined, 'per-variant scope must not carry family-pooled bands');
  });

  test('pooled cycle table is explicitly labelled as pooled', () => {
    assert.ok(insight.pooledCycle, 'pooledCycle must exist');
    assert.ok(insight.pooledCycle.iphoneTotal > 0, 'pooledCycle needs a denominator');
    assert.ok(typeof insight.pooledCycle.coveragePct === 'number', 'pooledCycle needs coverage');
  });
} else {
  console.log('  skip - iphone-price-insights.json not built yet (run: npm run analyse)');
}

// ---------------------------------------------------------------------------
if (!offline) {
  console.log('\nlive Algolia smoke test');
  (async () => {
    const https = require('https');
    const config = require('./algolia-config');

    const query = (params) => new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify({ params }));
      const req = https.request({
        hostname: `${config.APP_ID}-dsn.algolia.net`,
        path: `/1/indexes/${config.INDEX}/query`,
        method: 'POST',
        headers: {
          'x-algolia-application-id': config.APP_ID,
          'x-algolia-api-key': config.API_KEY,
          'content-type': 'application/json',
          'content-length': body.length,
        },
        timeout: 30000,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.write(body);
      req.end();
    });

    try {
      const filter = `category_v2.slug_paths:"${config.CATEGORY}"`;
      const res = await query(`query=&hitsPerPage=200&page=0&filters=${encodeURIComponent(filter)}`);
      eq(res.status, 200, 'status');
      const parsed = JSON.parse(res.body);
      assert.ok(parsed.hits.length > 0, 'the category should return listings');

      const records = parsed.hits.map(mapper.mapHit).filter(Boolean);
      assert.ok(records.length > 0, 'the mapper should map some hits');
      for (const r of records) {
        if (r.price !== null) assert.ok(Number.isInteger(r.price), 'price must be an integer');
        if (r.storageGb !== null) assert.ok(Number.isInteger(r.storageGb), 'storageGb must be an integer');
        if (r.model !== null) assert.ok(typeof r.model === 'string', 'model must be a string');
      }
      console.log(`  ok   mapped ${records.length} live listings from ${config.INDEX}`);
      console.log(`       e.g. ${records[0].model || '(no model)'} @ AED ${records[0].price}`);
      finish();
    } catch (err) {
      failed++;
      console.log(`  FAIL live Algolia query: ${err.message}`);
      finish();
    }
  })();
} else {
  finish();
}

function finish() {
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}
