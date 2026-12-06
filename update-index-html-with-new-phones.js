/**
 * Rebuild index.html from bootstrap.html + all-phones-from-db.json +
 * iphone-price-insights.json.
 *
 *   node update-index-html-with-new-phones.js
 *
 * Both datasets are embedded gzip-compressed + base64-encoded in
 * <script type="application/octet-stream"> blocks and inflated in the browser
 * with DecompressionStream (see Scraper/phone-data-embed.js):
 *
 *   id="phone-data"    <- all-phones-from-db.json     (every scraped listing)
 *   id="insight-data"  <- iphone-price-insights.json  (the price analysis)
 *
 * The analysis is embedded rather than recomputed in the browser: it is derived
 * from the same rows by analyse-iphone-prices.js, and computing it twice invites
 * the page and the printed report to disagree.
 *
 * A missing analysis is fatal - a page that silently renders no headline numbers
 * looks like a working dashboard with nothing in it.
 */

const fs = require('fs');
const path = require('path');
const embed = require('./Scraper/phone-data-embed');

const root = __dirname;
const templatePath = path.join(root, 'bootstrap.html');
const phonesPath = path.join(root, 'all-phones-from-db.json');
const insightPath = path.join(root, 'iphone-price-insights.json');
const outputPath = path.join(root, 'index.html');

function fail(message, code = 1) {
  console.error(`ERROR: ${message}`);
  process.exit(code);
}

function readExport(file, key) {
  const raw = fs.readFileSync(file, 'utf-8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    fail(`${path.basename(file)} is not valid JSON: ${err.message}`);
  }
  if (key) {
    const rows = parsed[key] || (Array.isArray(parsed) ? parsed : null);
    if (!Array.isArray(rows)) fail(`${path.basename(file)} has no "${key}" array`);
    return rows;
  }
  return parsed;
}

function embedDataset(html, payload, dataId, label) {
  const json = JSON.stringify(payload);
  const t0 = Date.now();
  const base64 = embed.compressStringToBase64(json);
  const html2 = embed.setDataBlock(html, base64, dataId);
  console.log(
    `${label.padEnd(10)}: ${(json.length / 1048576).toFixed(1)} MB -> ${(base64.length / 1048576).toFixed(1)} MB ` +
    `(${(100 - (base64.length / json.length) * 100).toFixed(1)}% smaller, ${((Date.now() - t0) / 1000).toFixed(1)}s)`
  );
  return { html: html2, base64 };
}

function main() {
  if (!fs.existsSync(templatePath)) fail(`template not found: ${templatePath}`);
  if (!fs.existsSync(phonesPath)) fail(`phone export not found: ${phonesPath} (run: npm run export)`);
  if (!fs.existsSync(insightPath)) fail(`price analysis not found: ${insightPath} (run: npm run analyse)`);

  let template = fs.readFileSync(templatePath, 'utf-8');

  if (template.includes('"listingId"')) {
    fail('bootstrap.html still contains inline listing data - it should only carry a data-block placeholder.');
  }

  console.log('reading', (fs.statSync(phonesPath).size / 1048576).toFixed(1), 'MB from', path.basename(phonesPath));
  const phones = readExport(phonesPath, 'Phone');
  if (phones.length === 0) fail('all-phones-from-db.json contains 0 listings - refusing to publish an empty page');
  console.log(`listings to embed: ${phones.length}`);

  const insight = readExport(insightPath, null);
  if (!insight.scopes || !Object.keys(insight.scopes).length) fail('iphone-price-insights.json has no scopes');
  const variantCount = Object.keys(insight.scopes).filter((k) => k.startsWith('variant:')).length;
  if (!variantCount) fail('iphone-price-insights.json has no variant scopes');
  if (!insight.scopes[insight.defaultScope]) fail(`defaultScope ${insight.defaultScope} is not in scopes`);
  console.log(`analysed scopes: ${variantCount} variants + `
    + `${Object.keys(insight.scopes).length - variantCount} families`);

  let html = template;
  const phoneBlock = embedDataset(html, { Phone: phones }, 'phone-data', 'listings');
  html = phoneBlock.html;
  const insightBlock = embedDataset(html, insight, 'insight-data', 'insights');
  html = insightBlock.html;

  // Guard: this must not have touched the dashboard code (see phone-data-embed.js
  // for the regression this protects against).
  embed.assertEmbeddable(html, {
    dataIds: ['phone-data', 'insight-data'],
    needles: [
      'renderScopeBar', 'selectScope', 'renderAll', 'renderVariant', 'renderFamily',
      'renderVariantChart', 'renderCohortTable', 'renderCycleScatter', 'renderCycleBands',
      'renderBattery', 'renderTierPeers', 'renderMethod',
      'applyFilters', 'setupEventListeners', 'populateFilters',
      'loadPhoneData', 'loadInsightData',
      'Dashboard initialization complete',
    ],
  });

  if (embed.readDataBlock(html, 'phone-data') !== phoneBlock.base64) fail('phone data block does not match what was written');
  if (embed.readDataBlock(html, 'insight-data') !== insightBlock.base64) fail('insight data block does not match what was written');

  const totalMb = html.length / 1048576;
  fs.writeFileSync(outputPath, html, 'utf-8');
  console.log(`\nwrote ${outputPath}`);
  console.log(`index.html : ${totalMb.toFixed(1)} MB (GitHub Pages limit: 100 MB)`);
  if (totalMb > 95) console.warn('WARNING: approaching the 100 MB GitHub Pages file limit.');
}

main();
