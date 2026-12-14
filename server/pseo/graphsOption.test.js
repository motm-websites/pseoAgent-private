import test from 'node:test';
import assert from 'node:assert/strict';
import { validateContentPreferences, graphsRequested, statsResearchRequested, statsRequested, checkPreferencesSupported, projectCapabilities } from './contentPreferences.js';
import { pageComponents, creditsForComponents, deliveredComponents, DEFAULT_COMPONENT_CREDITS } from '../billing/creditRules.js';
import { buildChartSpecs, resolveChart, renderChartSvg, renderChartHtml, chartFigures, renderedChartCount } from './statCharts.js';
import { collectPageStats, seriesStat } from './pageStats.js';
import { searchStats, filterSeries, seriesNumber } from '../lib/statsSearch.js';
import { verifySeries } from '../lib/statsVerify.js';
import { validatePage } from './seoValidation.js';
import { applyStatCitations } from './statCitations.js';

async function withEnv(env, fn) {
  const before = { PSEO_STATS_ENABLED: process.env.PSEO_STATS_ENABLED, AI_PROVIDER: process.env.AI_PROVIDER };
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}
const ON = { PSEO_STATS_ENABLED: 'true', AI_PROVIDER: undefined };
const openai = (prefs) => ({ ai_provider: 'openai', content_preferences: prefs });
const claude = (prefs) => ({ ai_provider: 'claude', content_preferences: prefs });

const TREND = { kind: 'trend', title: 'MSME exports', unit: 'USD billion', points: [{ label: '2021', value: '10' }, { label: '2022', value: '12.5' }, { label: '2023', value: '14' }], sourceUrl: 'https://commerce.gov.in/exports', sourceTitle: 'Exports', publishedDate: null };
const COMPARE = { kind: 'compare', title: 'Internet use by sector', unit: '%', points: [{ label: 'Manufacturing', value: '31' }, { label: 'Trade', value: '44' }, { label: 'Services', value: '52' }], sourceUrl: 'https://mospi.gov.in/asuse', sourceTitle: 'ASUSE', publishedDate: null };

// ---- preference ----

test('graphs: true is stored, false is the default, anything else is rejected', () => {
  assert.deepEqual(validateContentPreferences({ graphs: true }), { valid: true, value: { graphs: true } });
  assert.deepEqual(validateContentPreferences({ graphs: false }), { valid: true, value: null });
  assert.deepEqual(validateContentPreferences({ graphs: 'yes' }), { valid: false, error: 'graphs must be true or false' });
});

test('graphs run only with the master switch and OpenAI, and turn on the stats research without the stats option', async () => {
  await withEnv(ON, () => {
    assert.equal(graphsRequested(openai({ graphs: true })), true);
    assert.equal(statsRequested(openai({ graphs: true })), false, 'the stats option (and its credits) stays off');
    assert.equal(statsResearchRequested(openai({ graphs: true })), true);
    assert.equal(graphsRequested(claude({ graphs: true })), false);
    assert.equal(checkPreferencesSupported({ graphs: true }, 'github', claude({})), 'Graphs & charts: Available with OpenAI only.');
    assert.equal(projectCapabilities('github', openai({})).graphs.available, true);
  });
  await withEnv({ PSEO_STATS_ENABLED: undefined }, () => {
    assert.equal(graphsRequested(openai({ graphs: true })), false);
    assert.equal(projectCapabilities('github', openai({})).graphs.hidden, true);
  });
});

// ---- credits ----

test('credits: graphs is its own component, charged only when a chart is drawn', async () => {
  assert.equal(DEFAULT_COMPONENT_CREDITS.graphs, 2);
  await withEnv(ON, () => {
    assert.equal(pageComponents(openai({ graphs: true })).graphs, true);
    assert.equal(creditsForComponents(pageComponents(openai({ graphs: true }))).total, 12);
  });
  const stats = [seriesStat(TREND, 1)];
  const sections = [{ heading: 'Market', level: 'h2', bodyHtml: '<p>One.</p><p>Exports reached USD 14 billion [S1].</p><p>Three.</p>' }];
  const withChart = { stats, sections, charts: buildChartSpecs({ stats, sections }) };
  assert.equal(renderedChartCount(withChart), 1);
  assert.equal(deliveredComponents({ graphs: true }, withChart).graphs, true);
  assert.equal(deliveredComponents({ graphs: true }, { stats, sections, charts: [] }).graphs, false);
});

// ---- research ----

test('filterSeries: keeps well-formed series from search sources; drops bad points, blocked or unknown sources', () => {
  const sourcesByKey = new Map([
    ['commerce.gov.in/exports', { url: 'https://commerce.gov.in/exports', title: 'Exports' }],
    ['mospi.gov.in/asuse', { url: 'https://mospi.gov.in/asuse', title: null }],
    ['rival.com/x', { url: 'https://rival.com/x', title: null }],
  ]);
  const { series, dropped } = filterSeries(
    [
      TREND,
      { ...COMPARE, points: [{ label: 'A', value: '31' }, { label: 'B', value: '144' }, { label: 'C', value: '5' }] },
      { ...TREND, points: TREND.points.slice(0, 2) },
      { ...TREND, points: [...TREND.points.slice(0, 2), { label: '2023', value: 'about 14' }] },
      { ...TREND, sourceUrl: 'https://rival.com/x' },
      { ...TREND, sourceUrl: 'https://made-up.org/y' },
    ],
    { sourcesByKey, blocked: ['rival.com'] }
  );
  assert.equal(series.length, 1);
  assert.equal(series[0].title, 'MSME exports');
  assert.deepEqual(dropped.map((d) => d.reason), ['percent-out-of-range', 'point-count', 'bad-point', 'blocked-domain', 'url-not-in-search-results']);
  assert.equal(seriesNumber('1,234.5'), 1234.5);
  assert.equal(seriesNumber('12%'), null);
});

test('searchStats: asks for chart data only when wantSeries is on, and returns verified-source series', async () => {
  const reply = {
    status: 'completed',
    usage: { input_tokens: 1, output_tokens: 1 },
    output: [
      { type: 'web_search_call', status: 'completed', action: { type: 'search', sources: [{ url: 'https://commerce.gov.in/exports' }] } },
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ stats: [], series: [TREND] }), annotations: [] }] },
    ],
  };
  const calls = [];
  const generateImpl = async (p) => (calls.push(p), reply);
  const off = await searchStats({ keyword: 'msme exports', generateImpl });
  assert.doesNotMatch(calls[0].instructions, /Chart data/);
  assert.deepEqual(off.series, []);
  const on = await searchStats({ keyword: 'msme exports', wantSeries: true, generateImpl });
  assert.match(calls[1].instructions, /Chart data \(also required\)/);
  assert.equal(on.series.length, 1);
});

test('verifySeries: every point number and label must be on the source page', async () => {
  const page = (text) => async () => new Response(`<html><body>${text}</body></html>`, { headers: { 'content-type': 'text/html' } });
  const good = await verifySeries({ series: [TREND], fetchImpl: page('Exports: 2021 10; 2022 12.5; 2023 14 USD billion.') });
  assert.equal(good.series.length, 1);
  const missing = await verifySeries({ series: [TREND], fetchImpl: page('Exports: 2021 10; 2022 12.5; 2023 15.') });
  assert.equal(missing.series.length, 0);
  assert.match(missing.dropped[0].reason, /number-not-on-page \(2023: 14\)/);
});

test('collectPageStats: graphs on adds verified series as extra stats after the single stats', async () => {
  await withEnv(ON, async () => {
    const searchCalls = [];
    const stats = await collectPageStats({
      project: openai({ graphs: true }),
      entry: { keyword: 'msme exports' },
      aiConfig: { provider: 'openai' },
      deps: {
        searchStats: async (args) => (searchCalls.push(args), { stats: [{ id: 's1', value: '40%' }], series: [TREND] }),
        verifyStats: async ({ stats: s }) => ({ stats: s }),
        verifySeries: async ({ series }) => ({ series }),
      },
    });
    assert.equal(searchCalls[0].wantSeries, true);
    assert.equal(stats.length, 2);
    assert.equal(stats[1].id, 's2');
    assert.equal(stats[1].value, '14 USD billion');
    assert.equal(stats[1].series.points.length, 3);
  });
});

// ---- charts ----

const SECTIONS = [
  { heading: 'Intro', level: 'h2', bodyHtml: '<p>One.</p><p>Two.</p><p>Three.</p>' },
  { heading: 'Market', level: 'h2', bodyHtml: '<p>Exports rose to USD 14 billion [S1].</p><p>More.</p>' },
  { heading: 'Adoption', level: 'h2', bodyHtml: '<p>Text.</p><p>More text.</p>' },
];

test('buildChartSpecs: a cited series goes after its citation; an uncited one goes in a free body section', () => {
  const stats = [seriesStat(TREND, 1), seriesStat(COMPARE, 2)];
  const specs = buildChartSpecs({ stats, sections: SECTIONS });
  assert.deepEqual(specs, [
    { id: 'chart1', kind: 'series', statIds: ['s1'], sectionIndex: 1, sectionHeading: 'Market', afterParagraph: 1 },
    { id: 'chart2', kind: 'series', statIds: ['s2'], sectionIndex: 0, sectionHeading: 'Intro', afterParagraph: 2 },
  ]);
});

test('series charts: a trend is an SVG line with a data table; a comparison is bars; WordPress gets HTML bars', () => {
  const stats = [seriesStat(TREND, 1), seriesStat(COMPARE, 2)];
  const trend = renderChartSvg({ id: 'chart1', kind: 'series', statIds: ['s1'] }, stats);
  assert.match(trend, /<path d="M/);
  assert.match(trend, /<title>2022: 12\.5 USD billion<\/title>/);
  assert.match(trend, /<th scope="row">2021<\/th><td>10 USD billion<\/td>/);
  assert.match(trend, /commerce\.gov\.in/);
  const compare = resolveChart({ kind: 'series', statIds: ['s2'] }, stats);
  assert.equal(compare.kind, 'compare');
  assert.deepEqual(compare.rows.map((r) => r.display), ['31%', '44%', '52%']);
  const bars = renderChartSvg({ id: 'chart2', kind: 'series', statIds: ['s2'] }, stats);
  assert.match(bars, /width="270"/, '52% of a 520px track');
  const wp = renderChartHtml({ id: 'chart1', kind: 'series', statIds: ['s1'] }, stats);
  assert.doesNotMatch(wp, /<svg/);
  assert.match(wp, /width:100%/, 'largest value fills the track');
  const bigUnit = resolveChart({ kind: 'series', statIds: ['s1'] }, [seriesStat({ ...TREND, kind: 'compare' }, 1)]);
  assert.equal(bigUnit.title, 'MSME exports (USD billion)');
  assert.deepEqual(bigUnit.rows.map((r) => r.display), ['10', '12.5', '14']);
});

test('series charts reach the rendered page through applyStatCitations', () => {
  const stats = [seriesStat(TREND, 1)];
  const content = { stats, sections: SECTIONS, charts: buildChartSpecs({ stats, sections: SECTIONS }) };
  assert.equal(chartFigures(content).length, 1);
  assert.equal(applyStatCitations(content).images.length, 1);
});

test('validation: numbers from a verified series are allowed in the text', () => {
  const stats = [seriesStat(TREND, 1)];
  const content = { stats, sections: [{ heading: 'Market', bodyHtml: '<p>Exports grew from USD 10 billion in 2021 to USD 14 billion in 2023 [S1].</p>' }], faq: [], conclusion: { bodyHtml: '' } };
  const result = validatePage({ content, blueprint: {}, siteProfile: {}, entry: { id: 'e', keyword: 'msme exports' }, companyDataText: 'Acme' });
  assert.deepEqual(result.factual.unsupportedClaims, []);
  const unsupported = validatePage({ content: { ...content, stats: [] }, blueprint: {}, siteProfile: {}, entry: { id: 'e', keyword: 'msme exports' }, companyDataText: 'Acme' });
  assert.ok(unsupported.factual.unsupportedClaims.length > 0, 'the same numbers fail without the series');
});
