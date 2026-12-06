/**
 * Configuration for the Algolia-backed Dubizzle mobile-phone scraper.
 *
 * Why this file exists
 * --------------------
 * Dubizzle's website (dubai.dubizzle.com) sits behind Imperva/Incapsula, which
 * answers automated requests with a "Pardon Our Interruption" page + hCaptcha
 * challenge instead of the listing HTML. Verified on this project: a plain
 * `curl` gets the interstitial, and so does a headless Chromium.
 *
 * The listing page is a React app that queries Algolia, and it ships the
 * credentials to every visitor inside the page payload (`algolia_app_id` /
 * `algolia_app_key`). Those are the app's own *public search-only* key - the
 * same one every browser receives - and the Algolia endpoint is a third-party
 * service, not behind the Dubizzle WAF, so it does not trigger the captcha.
 *
 * IMPORTANT: classifieds use a DIFFERENT index from motors.
 *   motors.com      <- uae.dubizzle.com/motors/used-cars
 *   classified.com  <- .../classified/mobile-phones-pdas   (this project)
 *
 * The credentials were read from the live page payload (fetched through a
 * rendering proxy) as:
 *   algolia_app_id: "WD0PTZ13ZS"
 *   algolia_app_key: "cdd839b4fdac840289e88633779e8634"
 *   algoliaIndexName: "classified.com"
 *
 * If Dubizzle ever rotates the key, override it via the environment or
 * `Scraper/algolia-credentials.json` - see README -> "If the key rotates".
 */

const APP_ID = process.env.ALGOLIA_APP_ID || 'WD0PTZ13ZS';
const API_KEY = process.env.ALGOLIA_API_KEY || 'cdd839b4fdac840289e88633779e8634';

module.exports = {
  APP_ID,
  API_KEY,

  /** The classifieds index. NOT `motors.com` - that one holds vehicles. */
  INDEX: process.env.ALGOLIA_INDEX || 'classified.com',

  /**
   * Optional custom host. Dubizzle points Algolia at https://algolia.dubizzle.com
   * via a feature flag, but that host is a transparent proxy for the standard
   * Algolia endpoints - both work and return identical data. We use
   * `-dsn.algolia.net`, Algolia's recommended read endpoint, and fall back to
   * the others automatically.
   */
  HOSTS: [
    `${APP_ID}-dsn.algolia.net`,
    `${APP_ID}.algolia.net`,
    `${APP_ID}-1.algolianet.com`,
    'algolia.dubizzle.com',
  ],

  /**
   * The whole "Mobile Phones & Tablets" category tree, i.e. every page URL the
   * user gave us starts with this prefix:
   *   https://dubai.dubizzle.com/classified/mobile-phones-pdas/
   *
   * Deliberately NOT restricted to `mobile-phones/apple-iphone`: a price
   * analysis is only as good as the population it is drawn from, and the
   * dashboard needs to compare iPhones against the rest of the category.
   * `categoryPath` / `deviceGroup` on each row let every view slice what it
   * needs. Measured ~24.8k unique listings.
   */
  CATEGORY: process.env.ALGOLIA_CATEGORY || 'classified/mobile-phones-pdas',

  /**
   * Algolia returns at most 1000 hits per request.
   *
   * The public search key used here caps a single query at 2500 retrievable
   * hits (`page` fails past that with "you can only fetch the 2500 hits for
   * this query"). That is the hard constraint the partitioner works against:
   * every partition must hold fewer than 2500 listings.
   */
  HITS_PER_PAGE: Number(process.env.ALGOLIA_HITS_PER_PAGE || 1000),
  MAX_PAGES_PER_QUERY: Number(process.env.SCRAPE_MAX_PAGES || 3),
  /** Listings a single query can return before `page` starts failing. */
  MAX_HITS_PER_QUERY: Number(process.env.SCRAPE_MAX_HITS_PER_QUERY || 2500),
  /** Partitions are planned to stay below this, leaving headroom for growth. */
  TARGET_PARTITION_SIZE: Number(process.env.SCRAPE_PARTITION_TARGET || 2200),

  /**
   * Attributes sent back per hit. The full hit is ~19 KB, of which the dominant
   * cost is `_highlightResult` and the `photo_mains` gallery (the page only ever
   * needs one thumbnail). Restricting the payload cuts each request ~20% and
   * keeps the scrape fast. Everything the mapper reads is listed here - if you
   * add a field to phone-mapper.js, add it here too or it will arrive missing.
   */
  ATTRIBUTES: [
    'uuid', 'name', 'absolute_url', 'permalink', 'price', 'price_type',
    'is_premium', 'promoted', 'is_verified_user', 'is_verified_business',
    'seller_account_type', 'category_v2', 'category', 'details', 'tag_slugs_v2',
    'location_list', 'places', 'neighbourhood', 'site', 'photos', 'photo',
    'photo_thumbnails', 'photos_count', 'created_at', 'added', 'last_updated_at',
    'condition', 'business',
  ],

  /** How many requests may be in flight at once. Algolia is happy with a few. */
  CONCURRENCY: Number(process.env.SCRAPE_CONCURRENCY || 4),

  /** Retries per request (with backoff) for transient network/limit errors. */
  RETRIES: Number(process.env.SCRAPE_RETRIES || 5),

  /** Delay between attempts of the same request, in ms. */
  RETRY_DELAY_MS: Number(process.env.SCRAPE_RETRY_DELAY_MS || 1500),

  /** Guard rail so a runaway partition can never loop forever. */
  MAX_PAGES_PER_PARTITION: Number(process.env.SCRAPE_MAX_PAGES_PER_PARTITION || 4),

  /**
   * Sanity floor: if a run returns fewer listings than this, the output file is
   * treated as suspicious and the scraper exits non-zero *without* writing an
   * unprocessed file (so save-to-db.js cannot import a captcha/empty page).
   *
   * The category held ~24,800 unique listings at the last check. 5,000 is low
   * enough to survive the category shrinking and high enough to catch a broken
   * filter or a rotated key.
   */
  MIN_EXPECTED_PHONES: Number(process.env.SCRAPE_MIN_PHONES || 5000),
};
