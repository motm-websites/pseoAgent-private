import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyStats, looksLikeSeller, normalizeForMatch, numbersIn } from './statsVerify.js';

const html = (body) => `<html><head><script>var x = "Exports grew 99% last year";</script></head><body>${body}</body></html>`;
const stat = (sourceUrl, value, sentence, id = 's1') => ({ id, value, label: 'L', sentence, sourceUrl, sourceTitle: 'T', publishedDate: null });

// url -> Response factory; records each fetched URL.
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push(url);
    const route = routes[url];
    if (!route) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    return route(init);
  };
  return { impl, calls };
}
const htmlResponse = (body, status = 200) => () => new Response(html(body), { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

const GOV = 'https://www.pib.gov.in/release?id=1';
const NEWS = 'https://www.example-news.com/story';

test('verifyStats: keeps a stat whose number and sentence are on the page; ignores <script> text', async () => {
  const { impl } = fakeFetch({ [GOV]: htmlResponse('<p>These 6.5 crore MSME units have together provided employment to 28 crore people.</p>') });
  const out = await verifyStats({
    stats: [stat(GOV, '6.5 crore', 'These 6.5 crore MSME units have together provided employment to 28 crore people.'), stat(GOV, '99%', 'Exports grew 99% last year.', 's2')],
    keyword: 'b2b lead generation',
    fetchImpl: impl,
  });
  assert.deepEqual(out.stats.map((s) => s.value), ['6.5 crore']);
  assert.equal(out.dropped[0].reason, 'number-not-on-page', 'text inside <script> does not count');
});

test('verifyStats: drops when the number is missing, and when the sentence was reworded', async () => {
  const page = '<p>Internet subscribers rose to 1028.61 million at the end of December, a quarterly growth of 1.06%.</p>';
  const { impl } = fakeFetch({ [GOV]: htmlResponse(page) });
  const out = await verifyStats({
    stats: [
      stat(GOV, '1030 million', 'Internet subscribers rose to 1030 million at the end of December.'),
      stat(GOV, '1028.61 million', 'India now has more than a billion people online, according to new figures from the regulator.', 's2'),
    ],
    keyword: 'x',
    fetchImpl: impl,
  });
  assert.deepEqual(out.stats, []);
  assert.equal(out.dropped[0].reason, 'number-not-on-page');
  assert.match(out.dropped[1].reason, /^sentence-not-on-page \(\d+% match\)$/);
});

test('verifyStats: tolerates Indian digit grouping, curly quotes and extra whitespace', async () => {
  const { impl } = fakeFetch({ [GOV]: htmlResponse('<p>India’s MSMEs   employ\n 1,00,000 people in the cluster, said the  ministry.</p>') });
  const out = await verifyStats({ stats: [stat(GOV, '100000', "India's MSMEs employ 100000 people in the cluster, said the ministry.")], keyword: 'x', fetchImpl: impl });
  assert.equal(out.stats.length, 1);
});

test('verifyStats: reads PDFs through the PDF text extractor (line-break hyphenation still matches)', async () => {
  const PDF = 'https://mospi.gov.in/report.pdf';
  const { impl } = fakeFetch({ [PDF]: () => new Response(Buffer.from('%PDF-1.7 binary'), { headers: { 'content-type': 'application/pdf' } }) });
  let pdfCalls = 0;
  const pdfTextImpl = async () => {
    pdfCalls++;
    return 'Overall, it increased from 27% to 39% during ASUSE 2025 as com-\npared to ASUSE 2023-2024.';
  };
  const out = await verifyStats({ stats: [stat(PDF, '39%', 'Overall, it increased from 27% to 39% during ASUSE 2025 as compared to ASUSE 2023-2024.')], keyword: 'x', fetchImpl: impl, pdfTextImpl });
  assert.equal(pdfCalls, 1);
  assert.equal(out.stats.length, 1);
});

test('verifyStats: 404, network error, timeout and oversized pages drop their stats without throwing', async () => {
  const SLOW = 'https://slow.example.org/a';
  const BIG = 'https://big.example.org/a';
  const { impl } = fakeFetch({
    [GOV]: htmlResponse('gone', 404),
    [SLOW]: (init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))),
    [BIG]: () => new Response('x'.repeat(2000), { headers: { 'content-type': 'text/html' } }),
  });
  const out = await verifyStats({
    stats: [stat(GOV, '1%', 'a 1% b'), stat('https://nowhere.example.org/x', '2%', 'c 2% d', 's2'), stat(SLOW, '3%', 'e 3% f', 's3'), stat(BIG, '4%', 'g 4% h', 's4')],
    keyword: 'x',
    fetchImpl: impl,
    timeoutMs: 20,
    maxBytes: 1000,
  });
  assert.deepEqual(out.stats, []);
  assert.deepEqual(out.dropped.map((d) => d.reason), ['page http-404', 'page fetch-failed ENOTFOUND', 'page timeout', 'page too-large']);
});

test('verifyStats: PDFs get the larger size cap, HTML keeps the smaller one', async () => {
  const PDF = 'https://mospi.gov.in/big-report.pdf';
  const PAGE = 'https://www.example-news.com/long';
  const body = 'x'.repeat(2000);
  const { impl } = fakeFetch({
    [PDF]: () => new Response(body, { headers: { 'content-type': 'application/pdf' } }),
    [PAGE]: () => new Response(body, { headers: { 'content-type': 'text/html' } }),
  });
  const out = await verifyStats({
    stats: [stat(PDF, '5%', 'Exports grew 5% this year.'), stat(PAGE, '5%', 'Exports grew 5% this year.', 's2')],
    keyword: 'x',
    fetchImpl: impl,
    pdfTextImpl: async () => 'Exports grew 5% this year.',
    maxBytes: 1000,
    pdfMaxBytes: 3000,
  });
  assert.deepEqual(out.stats.map((s) => s.sourceUrl), [PDF]);
  assert.deepEqual(out.dropped.map((d) => d.reason), ['page too-large']);
});

test('verifyStats: drops a same-industry seller page, but never checks government pages for it', async () => {
  const sellerText = '<p>Pricing. Book a demo. Our B2B lead generation services deliver leads. 72% of B2B buyers research online before talking to sales.</p>';
  const { impl, calls } = fakeFetch({ [NEWS]: htmlResponse(sellerText), [GOV]: htmlResponse(sellerText) });
  const sentence = '72% of B2B buyers research online before talking to sales.';
  const out = await verifyStats({ stats: [stat(NEWS, '72%', sentence), stat(GOV, '72%', sentence, 's2'), stat(GOV, '72%', sentence, 's3')], keyword: 'B2B lead generation India', fetchImpl: impl });

  assert.deepEqual(out.dropped.map((d) => [d.sourceUrl, d.reason]), [[NEWS, 'seller-page-same-industry']]);
  assert.deepEqual(out.stats.map((s) => s.id), ['s1', 's2'], 'kept stats are renumbered');
  assert.equal(calls.length, 2, 'each URL is fetched once');
});

test('looksLikeSeller / normalizeForMatch / numbersIn helpers', () => {
  assert.equal(looksLikeSeller(normalizeForMatch('Request a quote — contact sales for die casting in Pune'), 'industrial die casting manufacturers Pune'), true);
  assert.equal(looksLikeSeller(normalizeForMatch('Pricing and free trial for our accounting software'), 'industrial die casting manufacturers Pune'), false, 'sales words alone are not enough');
  assert.equal(looksLikeSeller(normalizeForMatch('Die casting output in Pune rose 12% this year'), 'industrial die casting manufacturers Pune'), false, 'industry words alone are not enough');
  assert.deepEqual(numbersIn('Rs 1,028.61 million'), ['1028.61']);
  assert.equal(normalizeForMatch('It’s 1,00,000 — really.'), 'it s 100000 really');
});
