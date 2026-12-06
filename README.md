# Dubizzle Phone Scraper

Scrapes mobile-phone and PDA listings from
`https://dubai.dubizzle.com/classified/mobile-phones-pdas/`, stores them in SQLite
via Prisma, and builds a static `index.html` that answers one question:

> **What does an iPhone 17 actually cost in the UAE — brand new, and used?**

A sibling of [Dubbizle-Car-Scraper](../Dubbizle-Car-Scraper) and built the same way
(Algolia → JSON queue → Prisma → embedded static page), but the category, the
partitioning and the analysis are different enough to be their own project.

---

## Fresh clone

```bash
npm install
npm run db:setup       # creates prisma/prisma/dev.db from migrations
npm run db:seed        # restore the archive, then replay the derivation rules
npm run build:page     # export + analyse + rebuild index.html
```

`db:seed` ends with `Scraper/backfill-derived.js` on purpose: the archived scrape
file was written by an earlier version of the derivation rules, so importing it
restores the *old* derived columns unless they are replayed. Skipping that step
put all 1,991 tablets back into `mobile-phones`.

Then, for current data:

```bash
npm run scrape         # scrape -> save -> reclaim -> export -> analyse -> rebuild
```

A fresh clone has **no database and an empty `Scraper/unprocessed/`**. Archived
runs live in `Scraper/processed/`; `db:restore` moves them back into the import
queue and each filename carries its original scrape timestamp, so the rows come
back with their real `last_updated` values.

---

## The answer, as of the last scrape

Median **asking** prices. Each variant is priced on its own — they are different
products, and averaging them would produce a number that matches no phone you can
actually buy.

| Variant | Brand new | Used | Saving |
| --- | --- | --- | --- |
| iPhone 17 Pro Max | AED 4,450 | AED 4,000 | 10% |
| iPhone 17 Pro | AED 4,100 | AED 3,650 | 11% |
| iPhone 17 | AED 3,125 | AED 2,800 | 10% |
| iPhone 17 Air | AED 3,100 | AED 2,875 | 7% |
| iPhone 17 e | AED 2,200 | AED 2,149 | 2% |

Note that the base **iPhone 17 (AED 3,125) is *not* cheaper than the 17 Air
(AED 3,100)** — they trade places depending on storage and condition. Treating
"iPhone 17" as one product hides exactly this kind of detail.

`npm run analyse` prints the full per-variant breakdown (storage, cycle count,
battery health, emirate) and rewrites `iphone-price-insights.json`.

**The used market barely discounts a current-generation iPhone.** A ~10% gap
between sealed and used is far smaller than the 25–35% typical of an older
generation, because a used iPhone 17 is at most a few months old and most sellers
still want new-phone money. If you are buying, that is the number to argue with;
if you are selling, it is why listing at "new price minus a token amount" is
normal here.

### Filtering by model

The dashboard opens on a **sticky filter bar** at the top:

- **iPhone 17 variants** — one button per variant, showing its new median. Clicking
  one re-renders every panel (headline, storage chart, cohort table, cycle count,
  battery health, tier comparison) for that variant alone.
- **Other generations** — iPhone 18 down to SE. These show a variant table rather
  than a headline price, because a generation has no single honest price.

Scopes are namespaced (`variant:iPhone 17 Pro Max`, `family:iPhone 16`), so the
base model *iPhone 17* and the *iPhone 17* generation never collide.
## Why this is not a `SELECT AVG(price)`

A marketplace average is wrong in three separate ways, and each is corrected
explicitly. The dashboard's "How these numbers are made" section says the same
thing to the reader.

**1. Variants are different products.** An iPhone 17, 17 Air, 17 Pro and 17 Pro
Max are never averaged together — each is its own scope with its own statistics.
Within a variant, new and used are also never pooled: "brand new" requires
Dubizzle's condition *New* **and** age *Brand New*; a phone sold as New with age
"1 Year" is reported separately as *new / open box*.

**2. Some listings are not phones.** Measured on a live scrape, the cheapest
iPhone 17 listings were almost all one of:

| Listing | Price | What it is |
| --- | --- | --- |
| "Apple iPhone 17 Pro Max Master Copy" | AED 489 | counterfeit |
| "White iPhone 17 pro max lookalike" | AED 300 | counterfeit |
| "Original empty iPhone 17 Pro Max box" | AED 60 | packaging |
| "iPhone 17 Pro Max — for parts" | AED 800 | broken |

These are detected at scrape time (`phone-intel.detectExclusion`) and tagged in
`exclusionReason`. They stay in the table and are visible in the browse table, but
are excluded from every statistic. Leaving them in drags a Pro Max mean down by
more than a thousand dirhams.

**3. Prices have outliers.** Every headline is a **median** with an interquartile
range, plus a trimmed mean for comparison. Remaining outliers are fenced per
cohort at median ± 3 MAD (never tighter than 0.5×–2× the median), so a real AED
6,300 2TB phone is not "outlier-ed" by a standard set from 256GB phones.

A cohort needs at least 5 listings to publish a median, and cohorts under 10 are
marked **low n** in the UI.

---

## On cycle count — read this before trusting the cycle chart

Cycle count is **not a Dubizzle field**. It is parsed out of seller-written
titles ("100% Battery Health (24 Cycles)", "Open Box, 0 Cycle Count").

That has consequences the analysis is explicit about:

- **Only ~0.5% of iPhone listings state one** (48 of ~10,700 iPhones). The band
  table has cohorts of 6–17 listings.
- **The sample is biased.** Sellers who state a cycle count are the careful ones
  selling well-kept handsets; the neglected phones rarely advertise their cycles.
- **It is a claim, not a reading.** Nothing verifies it.

What the data does show, all iPhones pooled:

| Stated cycles | Listings | Median asking price |
| --- | --- | --- |
| 0 (sealed) | 8 | AED 4,550 |
| 1–50 | 17 | AED 4,500 |
| 51–200 | 6 | AED 3,375 |
| 201–500 | 7 | AED 3,700 |
| 500+ | 10 | AED 2,390 |

Within iPhone 17 Pro Max 256GB — where model and storage are held constant, so
cycles are the only thing moving — the correlation between stated cycles and
asking price is **r = −0.49 (n = 12)**. Direction is right, sample is small.

Cycle counts are reported **per variant** (18 for the 17 Pro Max, 6 for the 17
Pro, 2 for the base 17, 0 for the Air and the 17 e) *and* pooled across every
iPhone. The pooled
table is the only sample large enough to say anything at all — it just is not
model-specific, and the page labels it that way rather than quietly mixing it in.

Because cycle counts are so sparse, the page **also** reports Dubizzle's own
structured battery-health bucket (*Above 85%* / *Below 85%*) per variant, which
covers 682 used 17 Pro Max listings instead of 18, plus the seller-stated battery
percentage where given. If you want a defensible number, use those; the cycle
chart is supporting evidence, not proof.

---

## How the scrape works

The listing pages are behind Imperva/Incapsula. Both `curl` and headless Chromium
get "Pardon Our Interruption". The page is a React app whose listings come from
Algolia, and the **public search key ships to every browser** in the page payload.
This scraper queries that index directly — no browser, no captcha, and more
structured data than the DOM exposes.

```
index : classified.com        (NOT motors.com - that one holds vehicles)
app   : WD0PTZ13ZS
key   : cdd839b4fdac840289e88633779e8634   (public search-only key)
```

### Two limits shape the partitioning

1. `hitsPerPage` ≤ 1000.
2. **The public key retrieves at most 2,500 hits per query.** `page` past that
   fails with *"you can only fetch the 2500 hits for this query"*. This is much
   tighter than Algolia's usual 10,000 ceiling.

The category holds ~24,800 listings — ten times what one query can reach — so it
is cut up:

- `category_v2.slug_paths` is faceted, so the tree is read in one request.
  **Only leaves are used**: a parent's facet count is its whole subtree's total
  (the root says 24,809 while the category's true count is ~23,300), so scraping
  parents too would double-count.
- Two leaves exceed the cap on their own (apple-iphone ~11k, samsung ~3.4k).
  Those are split into **contiguous price bands** until each fragment fetches
  completely.
- Completeness is *verified, not assumed*: the planner fetches every partition
  during planning and asserts that the number of distinct listings it collected
  matches what the fetch pass delivers. A shortfall fails the run instead of
  publishing a partial scrape.

Measured: **~24,830 unique listings in ~81 s**, zero failed partitions.

Two other details worth knowing:

- **`nbHits` is unreliable on this index.** A price band that reports 13,064 hits
  actually contains 9,700 + 4,148 unique listings in its two halves. Every
  decision that matters is therefore made by fetching, not counting.
- The hits are already downloaded during planning, so the "fetch" pass is pure
  CPU. Fetching them twice was doubling the run time for nothing.

### If the key rotates

The key is embedded in the page payload at
`uae.dubizzle.com/classified/mobile-phones-pdas/`. To re-read it, load the page in
a real (headed) browser and search the HTML for `algolia_app_key`; a plain HTTP
request gets the captcha. Then either set `ALGOLIA_API_KEY` in the environment or
create `Scraper/algolia-credentials.json`:

```json
{ "appId": "WD0PTZ13ZS", "apiKey": "…", "index": "classified.com" }
```

---

## Commands

| Command | What it does |
| --- | --- |
| `npm run scrape` | full pipeline: scrape → DB → reclaim → export → analyse → rebuild page |
| `npm run scrape:count` | scrape and validate, write nothing (`--dry-run`) |
| `npm run scrape:test` | unit tests + a live Algolia smoke test |
| `npm run test:scrape` | unit tests only, no network |
| `npm run db:setup` | create/upgrade the database from migrations |
| `npm run db:seed` | restore the archive into the DB (fresh clone) |
| `npm run db:restore` | dry-run of the archive restore |
| `npm run db:save` | import `Scraper/unprocessed/*.json` into the DB |
| `npm run db:reclaim` | `VACUUM` the database |
| `npm run export` | write `all-phones-from-db.json` |
| `npm run analyse` | print the price report and write `iphone-price-insights.json` |
| `npm run sync:index` | rebuild `index.html` from the exports |
| `npm run build:page` | export + analyse + rebuild |
| `npm run studio` | Prisma Studio |

Extra scraper flags:

```bash
node Scraper/scraper.js --limit 200        # smoke test
node Scraper/scraper.js --out ../tmp.json  # custom output path
node Scraper/scraper.js --dry-run          # validate, write nothing
node Scraper/scraper.js --quiet
```

### Backfilling derived columns

`deviceGroup`, `modelFamily`, `exclusionReason`, `storageGb` and friends are
computed at scrape time. If a rule is fixed, rows already in the database keep the
old value until you replay the rules over the raw columns:

```bash
node Scraper/backfill-derived.js           # report what would change
node Scraper/backfill-derived.js --apply   # write it
```

---

## Layout

```
Scraper/
  algolia-config.js     index, category, limits, tunables
  phone-intel.js        model normalisation, condition buckets, cycle/battery
                        parsing, counterfeit detection, robust statistics
  phone-mapper.js       one Algolia hit -> one DB-shaped record
  scraper.js            tree discovery, price partitioning, fetch, validation
  save-to-db.js         queue -> SQLite (idempotent, chunked, merge-safe)
  backfill-derived.js   replay derivation rules over stored rows
  reclaim-db-space.js   VACUUM via the Prisma client
  restore-processed.js  archive -> import queue
  phone-data-embed.js   gzip+base64 embedding helpers
  engine-env.js         points Prisma at project-local engines before it loads
  test.js               unit tests + live smoke test
  unprocessed/          import queue     (git-ignored contents)
  processed/            archive          (git-ignored contents)
analyse-iphone-prices.js   the price analysis
export-phones-from-db.js   DB -> all-phones-from-db.json
update-index-html-with-new-phones.js   template + exports -> index.html
bootstrap.html             the dashboard template (no data inside)
index.html                 the published page (generated)
scripts/setup-engines.js   copies prisma engines + writes .engines/env.sh (postinstall)
```

### Import semantics

Identical to the car scraper, because those rules were verified there:

- a file's timestamp comes from its name (`<ISO>-<count>.json`), not from "now"
- a row is skipped when the file is not newer than `last_updated`
- nulls never clobber real data
- `last_updated` advances only when content actually changed
- a `PhoneHistory` row is written on insert and on price change
- duplicate listings within one file collapse, first occurrence wins
- files move to `processed/` only after their rows commit

Re-importing the same file is a no-op: `0 added, 0 updated`.

### Notes on the schema

- Everything in the category is stored — phones, tablets, accessories — because
  the iPhone numbers are only meaningful against the population they came from.
  `deviceGroup` splits them.
- No `@@index` declarations: every query is a primary-key lookup or a full scan
  for the export, so indexes would only cost disk on a 25k-row table.
- `createdAt` is when the **Dubizzle account** was created. `added` is when the
  listing was posted. They are not the same thing.

---

## If `prisma generate` fails with EPERM

On a machine where `~/.cache/prisma` is not writable, every `prisma` command dies
with:

```
EPERM: operation not permitted, utime '.../libquery-engine'
```

Before running a statement. `npm install` handles this: `scripts/setup-engines.js`
(postinstall) copies the already-downloaded engines into `.engines/` and writes
`.engines/env.sh`, which the prisma-invoking npm scripts source. If you invoke the
CLI directly, source it yourself:

```bash
. ./.engines/env.sh && npx prisma studio
```

Node entry points (`save-to-db.js`, `export-phones-from-db.js`,
`analyse-iphone-prices.js`, …) handle it automatically via
`Scraper/engine-env.js`.

---

## Caveats

- **Asking prices, not sale prices.** Nothing here observes a completed
  transaction. Treat the medians as an anchor for negotiation.
- **A single snapshot.** There is no time series yet — `PhoneHistory` starts
  accumulating price changes from the second scrape onward.
- **`iPhone Duo` is not a generation.** Listings with that (and other
  unrecognised) models are grouped as *iPhone (unspecified)* and excluded from the
  generation chart, where they would otherwise draw a phantom AED 9,500 line.
