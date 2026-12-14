import test from 'node:test';
import assert from 'node:assert/strict';
import { searchStats, normalizeDomains, buildBlockedDomains, PAID_DATA_DOMAINS, isSingleEntityStat, preferEnglishUrl } from './statsSearch.js';

// Responses API output items, as openai 7.5.0 types them.
const searchCall = (urls, status = 'completed') => ({
  type: 'web_search_call',
  id: 'ws_1',
  status,
  action: { type: 'search', query: 'q', sources: urls.map((url) => ({ type: 'url', url })) },
});
const citation = (url, title = 'Cited page') => ({ type: 'url_citation', url, title, start_index: 0, end_index: 1 });
const messageItem = (text, annotations = []) => ({
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations }],
});
const response = (output) => ({ status: 'completed', output, usage: { input_tokens: 100, output_tokens: 50 } });
const statJson = (stats) => JSON.stringify({ stats });
const stat = (sourceUrl, value = '42%') => ({ value, label: 'Share of firms', sentence: `About ${value} of firms did it.`, sourceUrl, sourceTitle: 'T', publishedDate: '2026-01-01' });

function fakeGenerate(reply) {
  const calls = [];
  const impl = async (params) => {
    calls.push(structuredClone(params));
    return reply;
  };
  return { impl, calls };
}

test('searchStats: drops a stat from a blocked domain even when it is a search source, and states the block in the instructions', async () => {
  const { impl, calls } = fakeGenerate(
    response([
      searchCall(['https://www.reuters.com/a', 'https://competitor.com/report']),
      messageItem(statJson([stat('https://reuters.com/a', '38%'), stat('https://blog.competitor.com/report', '61%')])),
    ])
  );
  const out = await searchStats({ keyword: 'b2b leads', blockedDomains: ['https://www.Competitor.com/path', 'competitor.com', 'not a domain'], maxUses: 2, generateImpl: impl });

  assert.deepEqual(calls[0].tools, [{ type: 'web_search' }]);
  assert.equal(calls[0].max_tool_calls, 2);
  assert.deepEqual(calls[0].include, ['web_search_call.action.sources']);
  assert.match(calls[0].instructions, /HARD RULE: never use, open or cite any page on these domains or their subdomains: competitor\.com\./);
  assert.equal(calls[0].model, 'gpt-6.1-terra');
  assert.equal(out.stats.length, 1);
  assert.equal(out.stats[0].id, 's1');
  assert.equal(out.stats[0].value, '38%');
  assert.deepEqual(out.raw.dropped.map((d) => d.reason), ['blocked-domain']);
});

test('searchStats: drops a stat whose URL is neither a search source nor cited; accepts cited-only URLs and utm_source=openai', async () => {
  const { impl } = fakeGenerate(
    response([
      searchCall(['https://data.worldbank.org/indicator/x/']),
      messageItem(
        statJson([stat('https://data.worldbank.org/indicator/x'), stat('https://www.livemint.com/y', '12%'), stat('https://made-up-source.org/stats', '9%')]),
        [citation('https://www.livemint.com/y?utm_source=openai', 'Mint')]
      ),
    ])
  );
  const out = await searchStats({ keyword: 'b2b leads', generateImpl: impl });

  assert.deepEqual(out.stats.map((s) => s.sourceUrl), ['https://data.worldbank.org/indicator/x/', 'https://www.livemint.com/y']);
  assert.equal(out.stats[1].sourceTitle, 'T', "the model's title wins when given");
  assert.deepEqual(out.raw.dropped, [{ sourceUrl: 'https://made-up-source.org/stats', value: '9%', reason: 'url-not-in-search-results' }]);
  assert.equal(out.sources.find((s) => s.url === 'https://www.livemint.com/y').title, 'Mint', 'utm_source=openai stripped, citation title kept');
});

test('searchStats: a failed web_search_call is an empty result, not an exception', async () => {
  const { impl } = fakeGenerate(response([searchCall([], 'failed'), messageItem(statJson([stat('https://reuters.com/a')]))]));
  const out = await searchStats({ keyword: 'b2b leads', generateImpl: impl });

  assert.deepEqual(out.sources, []);
  assert.deepEqual(out.stats, [], 'nothing can be verified without sources');
  assert.deepEqual(out.raw.searchErrors, ['search']);
});

test('searchStats: a non-OpenAI provider is skipped without any request', async () => {
  const { impl, calls } = fakeGenerate(response([]));
  const out = await searchStats({ keyword: 'b2b leads', provider: 'claude', generateImpl: impl });

  assert.deepEqual(out, { stats: [], series: [], sources: [], skipped: 'only-openai-supported' });
  assert.equal(calls.length, 0);
});

test('searchStats: unparseable model output keeps nothing and does not throw', async () => {
  const { impl } = fakeGenerate(response([searchCall(['https://reuters.com/a']), messageItem('Here are some stats: 38% of firms ([reuters.com](https://reuters.com/a))')]));
  const out = await searchStats({ keyword: 'b2b leads', generateImpl: impl });

  assert.deepEqual(out.stats, []);
  assert.equal(out.raw.usage.searches, 1);
});

test('searchStats: prompt prefers on-topic stats, allows newspapers/articles, and asks for recent data', async () => {
  const { impl, calls } = fakeGenerate(response([]));
  await searchStats({ keyword: 'b2b leads', generateImpl: impl });
  const { instructions } = calls[0];
  assert.match(instructions, /Statistics directly about the page topic/);
  assert.match(instructions, /Only if you cannot find enough of those: broader market context/);
  assert.match(instructions, /newspapers and news or business publications/);
  assert.match(instructions, /general informational articles/);
  assert.match(instructions, new RegExp(`published in ${new Date().getFullYear() - 3} or later`));
});

test('buildBlockedDomains: static list + client site + non-citable ranking domains + paid data sites, deduped', () => {
  const serp = {
    topOrganic: [
      { link: 'https://www.leadagency.example/services' },
      { link: 'https://www.reuters.com/markets/x' }, // citable news: not blocked
      { link: 'https://data.gov.in/resource/y' }, // .gov.in: not blocked
      { link: 'https://blog.belkins.io/post' }, // already on the static list
      { link: null },
    ],
  };
  const blocked = buildBlockedDomains({ keyword: 'b2b leads', project: { source_url: 'https://www.client-site.example/' }, serpResults: serp });

  assert.ok(blocked.includes('belkins.io'), 'static COMPETITOR_BLOCKLIST');
  assert.ok(blocked.includes('client-site.example'), "the client's own domain");
  assert.ok(blocked.includes('leadagency.example'), 'non-citable ranking competitor');
  assert.ok(blocked.includes('blog.belkins.io'));
  assert.ok(!blocked.includes('reuters.com') && !blocked.includes('data.gov.in'), 'citable sources stay allowed');
  for (const d of PAID_DATA_DOMAINS) assert.ok(blocked.includes(d), `paid data site ${d}`);
  assert.equal(new Set(blocked).size, blocked.length);
  assert.deepEqual(buildBlockedDomains({ serpResults: serp.topOrganic }).includes('leadagency.example'), true, 'accepts the topOrganic array directly');
});

test('searchStats: keeps at most 2 stats per source URL and drops single-company/plant/permit stats', async () => {
  const PDF = 'https://icrier.org/pdf/survey.pdf';
  const MPCB = 'https://www.mpcb.gov.in/minutes.pdf';
  const permit = { value: '13500 MT/A', label: 'Plant capacity', sentence: 'PP obtained Consent to Establish for Expansion of the plant – 13500 MT/A.', sourceUrl: MPCB };
  const { impl, calls } = fakeGenerate(
    response([searchCall([PDF, MPCB]), messageItem(statJson([stat(PDF, '57%'), stat(PDF, '32%'), stat(PDF, '70%'), permit]))])
  );
  const out = await searchStats({ keyword: 'b2b leads', generateImpl: impl });

  assert.deepEqual(out.stats.map((s) => s.value), ['57%', '32%']);
  assert.deepEqual(out.raw.dropped.map((d) => d.reason), ['max-per-source', 'single-entity']);
  assert.match(calls[0].instructions, /Never a figure about one company, one plant or factory, one project, or one permit or licence\./);
  assert.match(calls[0].instructions, /At most 2 statistics from the same page\./);
});

test('isSingleEntityStat: catches company/plant/permit wording, not ordinary industry sentences', () => {
  assert.equal(isSingleEntityStat({ label: 'Revenue', sentence: 'Acme Castings Pvt Ltd reported revenue of Rs 40 crore.' }), true);
  assert.equal(isSingleEntityStat({ label: 'Capacity', sentence: 'The plant can produce 9000 MT/A.' }), true);
  assert.equal(isSingleEntityStat({ label: 'Credit access', sentence: 'About 40% of MSMEs have limited access to formal credit.' }), false);
  assert.equal(isSingleEntityStat({ label: 'Turnover', sentence: "The sector's turnover in FY24 was Rs. 6.14 lakh crore." }), false);
});

test('English only: a stat whose quote or label has non-Latin script is dropped (code check)', async () => {
  const PIB = 'https://www.pib.gov.in/PressReleasePage.aspx?PRID=2142170&lang=2&reg=3';
  const hindiQuote = { value: '6.5 crore', label: 'MSME units', sentence: 'देश में 6.5 crore MSME इकाइयाँ हैं।', sourceUrl: PIB };
  const hindiLabel = { value: '30.1%', label: 'जीडीपी में हिस्सा', sentence: 'MSMEs account for 30.1% of GDP.', sourceUrl: PIB };
  const { impl, calls } = fakeGenerate(response([searchCall([PIB]), messageItem(statJson([hindiQuote, hindiLabel]))]));
  const out = await searchStats({ keyword: 'msme', generateImpl: impl });
  assert.deepEqual(out.stats, []);
  assert.deepEqual(out.raw.dropped.map((d) => d.reason), ['non-english', 'non-english']);
  assert.match(calls[0].instructions, /English only: use English-language pages .* \(pib\.gov\.in\) use the English version \(lang=1\)/);
});

test('English only: PIB links point at the English release (lang=1); value/sentence stay as on the source, display uses international numbers', async () => {
  const PIB = 'https://www.pib.gov.in/PressReleasePage.aspx?PRID=2142170&lang=2&reg=3';
  const s = { value: '6.5 crore', label: '6.5 crore MSME units in India', sentence: 'These 6.5 crore MSME units have together provided employment to 28 crore people.', sourceUrl: PIB };
  const { impl } = fakeGenerate(response([searchCall([PIB]), messageItem(statJson([s]))]));
  const [stat] = (await searchStats({ keyword: 'msme', generateImpl: impl })).stats;
  assert.equal(stat.sourceUrl, 'https://www.pib.gov.in/PressReleasePage.aspx?PRID=2142170&lang=1&reg=3');
  assert.equal(stat.value, '6.5 crore', 'kept for verification against the source page');
  assert.equal(stat.sentence, s.sentence, 'kept for verification');
  assert.equal(stat.displayValue, '65 million');
  assert.equal(stat.label, '65 million MSME units in India');
});

test('preferEnglishUrl: only PIB links with a non-English lang are changed', () => {
  assert.equal(preferEnglishUrl('https://pib.gov.in/x.aspx?PRID=1&lang=2'), 'https://pib.gov.in/x.aspx?PRID=1&lang=1');
  assert.equal(preferEnglishUrl('https://www.pib.gov.in/x.aspx?PRID=1&lang=1'), 'https://www.pib.gov.in/x.aspx?PRID=1&lang=1');
  assert.equal(preferEnglishUrl('https://www.pib.gov.in/x.aspx?PRID=1'), 'https://www.pib.gov.in/x.aspx?PRID=1', 'no lang param: unchanged');
  assert.equal(preferEnglishUrl('https://example.org/a?lang=2'), 'https://example.org/a?lang=2', 'other sites untouched');
  assert.equal(preferEnglishUrl('not a url'), 'not a url');
});

test('normalizeDomains: bare lowercase hostnames, deduped, invalid entries dropped', () => {
  assert.deepEqual(normalizeDomains(['https://WWW.Belkins.io/blog', 'belkins.io', 'sub.example.co.in', 'localhost', '', null]), ['belkins.io', 'sub.example.co.in']);
});
