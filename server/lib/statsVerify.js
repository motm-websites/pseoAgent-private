import * as cheerio from 'cheerio';
import { PDFParse } from 'pdf-parse';
import { classifySource } from '../pseo/sourceClassifier.js';

// Stats research, step 2: open every stat's source page and keep the stat
// only if the number AND most of the quoted sentence are really on it, and
// the page isn't a seller in the same industry. Never throws — a page that
// can't be fetched or read just drops its stats, with the reason logged.

const LOG = '[pseo:stats]';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // HTML and other text
const DEFAULT_PDF_MAX_BYTES = 30 * 1024 * 1024; // government reports (e.g. MoSPI full reports) are often large PDFs
// Share of the quoted sentence's 4-word sequences that must be on the page.
// Below 1 because PDF text has line-break hyphenation and odd spacing.
const MIN_SENTENCE_MATCH = 0.6;
const SHINGLE = 4;

const SALES_PHRASES = [
  'pricing', 'request a demo', 'book a demo', 'schedule a demo', 'free demo', 'get a quote', 'request a quote',
  'contact sales', 'talk to sales', 'free trial', 'free consultation', 'our clients', 'our services', 'hire us', 'buy now', 'add to cart',
];
const STOPWORDS = new Set(['and', 'for', 'the', 'with', 'from', 'near', 'best', 'top', 'how', 'what', 'why', 'india']);

// Lowercase words; "1,028.61" -> "1028.61" (also Indian 1,00,000 grouping);
// every other punctuation mark, quote style or dash is just a separator.
export function normalizeForMatch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/(\d),(?=\d)/g, '$1')
    .replace(/(\d)\.(?=\d)/g, '$1\u0000')
    .replace(/[^a-z0-9%\u0000ऀ-ॿ]+/g, ' ')
    .replace(/\u0000/g, '.')
    .trim();
}

// The digits of a stat's value: "Rs 1,028.61 million" -> ["1028.61"].
export function numbersIn(value) {
  return (normalizeForMatch(value).match(/\d+(?:\.\d+)?/g) || []);
}

function hasNumber(pageNorm, num) {
  return new RegExp(`(^|[^0-9.])${num.replace('.', '\\.')}($|[^0-9])`).test(pageNorm);
}

export function sentenceMatch(pageNorm, sentence) {
  const words = normalizeForMatch(sentence).split(' ').filter(Boolean);
  if (!words.length) return 0;
  if (words.length <= SHINGLE) return pageNorm.includes(words.join(' ')) ? 1 : 0;
  let found = 0;
  const total = words.length - SHINGLE + 1;
  for (let i = 0; i < total; i++) if (pageNorm.includes(words.slice(i, i + SHINGLE).join(' '))) found++;
  return found / total;
}

// Simple, deliberately conservative: at least 2 sales phrases AND most of
// the keyword's industry words on the same page.
export function looksLikeSeller(pageNorm, keyword) {
  const sales = SALES_PHRASES.filter((p) => pageNorm.includes(p)).length;
  const terms = [...new Set(normalizeForMatch(keyword).split(' ').filter((w) => w.length > 2 && !STOPWORDS.has(w)))];
  if (!terms.length) return false;
  const industry = terms.filter((t) => new RegExp(`\\b${t}`).test(pageNorm)).length;
  return sales >= 2 && industry >= Math.max(2, Math.ceil(terms.length / 2));
}

async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > maxBytes) return { error: 'too-large' };
  const reader = response.body?.getReader();
  if (!reader) return { buffer: Buffer.from(await response.arrayBuffer()) };
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return { error: 'too-large' };
    }
    chunks.push(value);
  }
  return { buffer: Buffer.concat(chunks) };
}

async function defaultPdfText(buffer) {
  const parser = new PDFParse({ data: buffer });
  try {
    return (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }
}

// -> { text } or { error } (a short reason string)
export async function fetchPageText(url, { fetchImpl = fetch, pdfTextImpl = defaultPdfText, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, pdfMaxBytes = DEFAULT_PDF_MAX_BYTES } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; StatsVerifier/1.0)', accept: 'text/html,application/pdf;q=0.9,*/*;q=0.5' },
    });
    if (!response.ok) return { error: `http-${response.status}` };
    const type = String(response.headers.get('content-type') || '').toLowerCase();
    const expectPdf = type.includes('pdf') || /\.pdf($|[?#])/i.test(url);
    const { buffer, error } = await readCapped(response, expectPdf ? pdfMaxBytes : maxBytes);
    if (error) return { error };
    if (type.includes('pdf') || buffer.subarray(0, 5).toString('latin1') === '%PDF-') {
      return { text: await pdfTextImpl(buffer) };
    }
    if (type.includes('html') || type.includes('text/') || !type) {
      const $ = cheerio.load(buffer.toString('utf8'));
      $('script, style, noscript, svg, template').remove();
      return { text: $('body').text() || $.root().text() };
    }
    return { error: `unsupported-type ${type.split(';')[0]}` };
  } catch (err) {
    return { error: err?.name === 'AbortError' ? 'timeout' : `fetch-failed ${err?.cause?.code || err?.message || ''}`.trim() };
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyStats({ stats, keyword, fetchImpl, pdfTextImpl, timeoutMs, maxBytes, pdfMaxBytes, minSentenceMatch = MIN_SENTENCE_MATCH } = {}) {
  const pages = new Map(); // one fetch per URL, even if several stats share it
  const kept = [];
  const dropped = [];
  for (const stat of Array.isArray(stats) ? stats : []) {
    if (!pages.has(stat.sourceUrl)) pages.set(stat.sourceUrl, fetchPageText(stat.sourceUrl, { fetchImpl, pdfTextImpl, timeoutMs, maxBytes, pdfMaxBytes }));
    let page;
    try {
      page = await pages.get(stat.sourceUrl);
    } catch (err) {
      page = { error: `read-failed ${err?.message || ''}`.trim() };
    }
    let reason = page.error ? `page ${page.error}` : null;
    let match = null;
    if (!reason) {
      const pageNorm = normalizeForMatch(page.text);
      const numbers = numbersIn(stat.value);
      match = sentenceMatch(pageNorm, stat.sentence);
      if (!numbers.length) reason = 'value-has-no-number';
      else if (!numbers.every((n) => hasNumber(pageNorm, n))) reason = 'number-not-on-page';
      else if (match < minSentenceMatch) reason = `sentence-not-on-page (${Math.round(match * 100)}% match)`;
      else if (classifySource(stat.sourceUrl).classification !== 'CITABLE' && looksLikeSeller(pageNorm, keyword)) reason = 'seller-page-same-industry';
    }
    if (reason) {
      dropped.push({ id: stat.id, value: stat.value, sourceUrl: stat.sourceUrl, reason });
      console.log(`${LOG} verify dropped ${stat.id} (${reason}): ${stat.value} — ${stat.sourceUrl}`);
    } else {
      kept.push(stat);
      console.log(`${LOG} verify kept ${stat.id}: ${stat.value} (${Math.round(match * 100)}% sentence match) — ${stat.sourceUrl}`);
    }
  }
  // Renumber so ids stay s1..sN for the writer.
  const verified = kept.map((s, i) => ({ ...s, id: `s${i + 1}` }));
  console.log(`${LOG} verify done — checked=${(stats || []).length} kept=${verified.length} dropped=${dropped.length} pagesFetched=${pages.size}`);
  return { stats: verified, dropped };
}

// Graphs & charts: open each data series' source page and keep the series
// only if EVERY point's number and its label (year or category) are on it.
// A chart is all-or-nothing: one missing point drops the whole series.
// Never throws. `pages` (optional) shares fetches with verifyStats().
export async function verifySeries({ series, keyword, fetchImpl, pdfTextImpl, timeoutMs, maxBytes, pdfMaxBytes } = {}) {
  const pages = new Map();
  const kept = [];
  const dropped = [];
  for (const s of Array.isArray(series) ? series : []) {
    if (!pages.has(s.sourceUrl)) pages.set(s.sourceUrl, fetchPageText(s.sourceUrl, { fetchImpl, pdfTextImpl, timeoutMs, maxBytes, pdfMaxBytes }));
    let page;
    try {
      page = await pages.get(s.sourceUrl);
    } catch (err) {
      page = { error: `read-failed ${err?.message || ''}`.trim() };
    }
    let reason = page.error ? `page ${page.error}` : null;
    if (!reason) {
      const pageNorm = normalizeForMatch(page.text);
      const points = Array.isArray(s.points) ? s.points : [];
      const missingNumber = points.find((p) => {
        const nums = numbersIn(p.value);
        return !nums.length || !nums.every((n) => hasNumber(pageNorm, n));
      });
      const missingLabel = points.find((p) => {
        const label = normalizeForMatch(p.label);
        return !label || !pageNorm.includes(label);
      });
      if (!points.length) reason = 'no-points';
      else if (missingNumber) reason = `number-not-on-page (${missingNumber.label}: ${missingNumber.value})`;
      else if (missingLabel) reason = `label-not-on-page (${missingLabel.label})`;
      else if (classifySource(s.sourceUrl).classification !== 'CITABLE' && looksLikeSeller(pageNorm, keyword)) reason = 'seller-page-same-industry';
    }
    if (reason) {
      dropped.push({ title: s.title, sourceUrl: s.sourceUrl, reason });
      console.log(`${LOG} verify dropped series "${s.title}" (${reason}) — ${s.sourceUrl}`);
    } else {
      kept.push(s);
      console.log(`${LOG} verify kept series "${s.title}" (${s.points.length} points) — ${s.sourceUrl}`);
    }
  }
  return { series: kept, dropped };
}
