/**
 * Helpers for embedding the phone dataset and the price analysis into
 * bootstrap.html / index.html.
 *
 * Why compression
 * ---------------
 * The full table as raw JSON is ~33 MB. Gzip + base64 brings that to a few
 * megabytes, so the static page stays comfortably inside GitHub Pages' 100 MB
 * limit and loads without a backend. The browser inflates it at load with the
 * built-in DecompressionStream: no library, no extra request.
 *
 * Layout
 * ------
 *   <script type="application/octet-stream" id="phone-data">BASE64</script>
 *   <script type="application/octet-stream" id="insight-data">BASE64</script>
 *
 * IMPORTANT: block replacement is done by index, never by regex. An earlier
 * version of this helper in the car project used a regex that matched a
 * `<script id="...">` inside a JS comment and swallowed 178 KB of dashboard code.
 * `assertEmbeddable` exists to make that class of failure loud.
 */

const zlib = require('zlib');

const DATA_CLOSE = '</script>';
/** Unique insertion point carried by bootstrap.html. */
const DATA_MARKER = '<!-- Data blocks are inserted here by update-index-html-with-new-phones.js -->';
const blockOpen = (dataId) => `<script type="application/octet-stream" id="${dataId}">`;

/** Locate a data block as an index range (no regex: see the note above). */
function findDataBlock(html, dataId) {
  const open = blockOpen(dataId);
  const start = html.indexOf(open);
  if (start === -1) return null;
  const bodyStart = start + open.length;
  const close = html.indexOf(DATA_CLOSE, bodyStart);
  if (close === -1) return null;
  return { start, bodyStart, end: close + DATA_CLOSE.length };
}

/** @returns {string} the base64 payload currently embedded ('' when absent) */
function readDataBlock(html, dataId) {
  const range = findDataBlock(html, dataId);
  if (!range) return '';
  return html.slice(range.bodyStart, range.end - DATA_CLOSE.length).replace(/\s+/g, '');
}

/** Replace or append a data block. Replace-by-index only. */
function setDataBlock(html, base64, dataId) {
  if (typeof base64 !== 'string' || !base64) throw new Error('setDataBlock: base64 payload required');
  if (/[<>]/.test(base64)) throw new Error('setDataBlock: base64 payload must not contain angle brackets');
  const block = `${blockOpen(dataId)}${base64}${DATA_CLOSE}`;
  const range = findDataBlock(html, dataId);
  if (range) return html.slice(0, range.start) + block + html.slice(range.end);
  // Insert at the template's explicit anchor.
  //
  // Anchoring on the literal closing-body tag was wrong twice over: the page's
  // own JavaScript comments mention that tag, so `indexOf` matched inside a
  // comment and cut the script in half, while `lastIndexOf` only happened to work
  // until a second block was appended. A dedicated marker cannot be confused with
  // page content.
  //
  // Placement matters: a <script> that sits after the closing body tag is still
  // parsed and executed, but browsers do not put it in the document tree, so
  // document.getElementById() never finds it - the page then sits on
  // "data block not found" with the payload visibly present in the file.
  const at = html.indexOf(DATA_MARKER);
  if (at !== -1) {
    return `${html.slice(0, at)}${block}\n${html.slice(at)}`;
  }

  // Fallback for a template without the marker: the LAST `</body>` is the real
  // one, because any earlier occurrence is inside a comment or a string.
  const bodyClose = html.lastIndexOf('</body>');
  if (bodyClose === -1) throw new Error('setDataBlock: no data marker and no </body> to insert before');
  return `${html.slice(0, bodyClose)}${block}\n${html.slice(bodyClose)}`;
}

/** gzip + base64 of an already-serialised JSON string. */
function compressStringToBase64(json) {
  return zlib.gzipSync(Buffer.from(json, 'utf-8'), { level: 9 }).toString('base64');
}

/**
 * Assert the produced page is structurally sound and did not lose dashboard code.
 * @param {string} html
 * @param {{minBytes?:number, dataIds?:string[], needles?:string[]}} [opts]
 */
function assertEmbeddable(html, opts = {}) {
  const problems = [];
  const minBytes = opts.minBytes || 20000;
  const dataIds = opts.dataIds || ['phone-data', 'insight-data'];

  if (html.length < minBytes) problems.push(`page is only ${html.length} bytes (expected > ${minBytes})`);

  for (const needle of (opts.needles || [])) {
    if (!html.includes(needle)) problems.push(`missing expected code: ${needle}`);
  }

  for (const dataId of dataIds) {
    const open = blockOpen(dataId);
    const first = html.indexOf(open);
    if (first === -1) { problems.push(`no ${dataId} block found`); continue; }
    if (html.indexOf(open, first + 1) !== -1) problems.push(`more than one ${dataId} block`);

    // Validate the payload with a linear scan, NOT a regex: a quantified
    // character class over a multi-megabyte newline-free base64 string
    // backtracks catastrophically.
    const range = findDataBlock(html, dataId);
    const body = range ? html.slice(range.bodyStart, range.end - DATA_CLOSE.length) : '';
    for (let i = 0; i < body.length; i++) {
      const c = body.charCodeAt(i);
      const isB64 = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)
        || c === 43 || c === 47 || c === 61
        || c === 10 || c === 13 || c === 32 || c === 9;
      if (!isB64) {
        problems.push(`${dataId} contains a non-base64 character at offset ${i}: ${JSON.stringify(body[i])}`);
        break;
      }
    }
  }

  if (!/<\/html>\s*$/i.test(html.trim())) problems.push('page does not end with </html>');
  const scriptOpens = (html.match(/<script\b/gi) || []).length;
  const scriptCloses = (html.match(/<\/script>/gi) || []).length;
  if (scriptOpens !== scriptCloses) {
    problems.push(`unbalanced script tags: ${scriptOpens} open vs ${scriptCloses} close`);
  }

  if (problems.length) throw new Error(`embedded page failed validation:\n  - ${problems.join('\n  - ')}`);
  return true;
}

/** Inflate a page's data block (used by tests; mirrors the browser path). */
function decompressPageData(html, dataId) {
  const b64 = readDataBlock(html, dataId);
  if (!b64) throw new Error(`no ${dataId} block in page`);
  return JSON.parse(zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf-8'));
}

module.exports = {
  DATA_CLOSE,
  DATA_MARKER,
  findDataBlock,
  readDataBlock,
  setDataBlock,
  compressStringToBase64,
  assertEmbeddable,
  decompressPageData,
};
