import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChartSpecs, percentOf, changeOf, resolveChart, renderChartSvg, renderChartHtml, chartFigures, populationOf, refreshChartSpecs } from './statCharts.js';
import { fetchPageText } from '../lib/statsVerify.js';
import { buildFigureHtml } from './imagePlacement.js';
import { renderStaticHtmlPage, renderContentBodyHtml } from './staticPageRenderer.js';
import { renderPageTsx } from './renderPage.js';
import { generateNextjsPage } from './nextjsComponentGenerator.js';

const stat = (id, value, label, sentence = `${label}: ${value}.`, sourceUrl = `https://www.example-news.com/${id}`) => ({ id, value, label, sentence, sourceUrl, sourceTitle: 'T', publishedDate: null });
const S1 = stat('s1', '57%', 'MSMEs selling mainly B2B', 'About 57% of the enterprises sell B2B.', 'https://icrier.org/pdf/survey.pdf');
const S2 = stat('s2', '32 per cent', 'MSMEs selling mostly online'); // same population as S1, different source
const S3 = stat('s3', '39%', 'Establishments using the internet for business', 'Overall, it increased from 27% to 39% during ASUSE 2025 as compared to ASUSE 2023-2024.', 'https://mospi.gov.in/asuse.pdf');
const S4 = stat('s4', '2.3 times', 'More likely to exceed targets');

const SECTIONS = [
  { heading: 'Intro', level: 'h2', bodyHtml: '<p>One.</p><p>Two [S3].</p><p>Three.</p>' },
  { heading: 'Market', level: 'h2', bodyHtml: '<p>About 57% sell B2B [S1].</p><p>And 32 per cent sell online [S2]. Also 2.3 times [S4].</p>' },
  { heading: 'Frequently Asked Questions', level: 'h2', bodyHtml: '<p>[S1]</p>' },
];

test('percentOf / changeOf: only percentages; a change only when the verified sentence ends at the stat value', () => {
  assert.equal(percentOf('57%'), 57);
  assert.equal(percentOf('61.5 per cent'), 61.5);
  assert.equal(percentOf('Nearly 60%'), 60);
  assert.equal(percentOf('2.3 times'), null);
  assert.equal(percentOf('Rs. 6.14 lakh crore'), null);
  assert.deepEqual(changeOf(S3), { from: 27, to: 39 });
  assert.equal(changeOf({ ...S3, value: '41%' }), null, 'sentence must end at the stat value');
  assert.equal(changeOf(S1), null);
});

test('buildChartSpecs: a before/after chart + a bar chart of the other cited % stats, placed after the citing paragraph', () => {
  const specs = buildChartSpecs({ stats: [S1, S2, S3, S4], sections: SECTIONS });
  assert.deepEqual(specs, [
    { id: 'chart1', kind: 'change', statIds: ['s3'], sectionIndex: 0, sectionHeading: 'Intro', afterParagraph: 2 },
    { id: 'chart2', kind: 'bars', statIds: ['s1', 's2'], sectionIndex: 1, sectionHeading: 'Market', afterParagraph: 1 },
  ]);
  assert.ok(!JSON.stringify(specs).match(/57|32|39/), 'specs never store numbers');
});

test('buildChartSpecs: never forces a chart', () => {
  assert.deepEqual(buildChartSpecs({ stats: [S1, S4], sections: SECTIONS }), [], 'only one % stat cited');
  assert.deepEqual(buildChartSpecs({ stats: [S1, S2], sections: [{ heading: 'A', level: 'h2', bodyHtml: '<p>no markers</p>' }] }), [], 'stats not cited in the body');
  assert.deepEqual(buildChartSpecs({ stats: [S1, S2], sections: [SECTIONS[2]] }), [], 'FAQ-shaped sections do not count');
  assert.deepEqual(buildChartSpecs({ stats: [], sections: SECTIONS }), []);
});

test('populationOf: first meaningful word of the label, singular', () => {
  assert.equal(populationOf('MSMEs with a website or web page'), 'msme');
  assert.equal(populationOf('Share of MSMEs using CRM software'), 'msme');
  assert.equal(populationOf('Indian B2B marketers using video'), 'b2b');
  assert.equal(populationOf('Firms selling mostly online'), 'firm');
  assert.equal(populationOf(''), null);
});

test('bars only compare like with like: same source OR same population, else no chart', () => {
  const two = (a, b) => buildChartSpecs({ stats: [a, b], sections: [{ heading: 'A', level: 'h2', bodyHtml: '<p>x [S1] y [S2]</p><p>z</p>' }, { heading: 'B', level: 'h2', bodyHtml: '<p>m</p>' }] });
  const firms = stat('s2', '32 per cent', 'Firms selling mostly online'); // other population, other source
  assert.deepEqual(two(S1, firms), [], 'different source AND different population');
  assert.equal(two(S1, S2)[0]?.kind, 'bars', 'same population (MSMEs), different sources');
  const sameSource = stat('s2', '15%', 'Firms exporting goods', 's', 'https://icrier.org/pdf/survey.pdf');
  assert.equal(two(S1, sameSource)[0]?.kind, 'bars', 'same source page, different populations');
});

test('refreshChartSpecs: after a section rewrite the charts follow the stats still cited', () => {
  const content = { stats: [S1, S2, S3, S4], sections: SECTIONS.map((s) => ({ ...s })) };
  assert.equal(refreshChartSpecs(content).charts.length, 2);
  content.sections[1] = { ...content.sections[1], bodyHtml: '<p>Rewritten without the B2B figure. 32 per cent sell online [S2].</p>' };
  assert.deepEqual(refreshChartSpecs(content).charts.map((c) => c.kind), ['change'], 'S1 no longer cited: one % stat left, no bar chart');
  const noStats = { sections: SECTIONS };
  assert.equal(refreshChartSpecs(noStats), noStats, 'pages without stats are untouched');
});

test('PDF cap is 30 MB by default (HTML stays 5 MB)', async () => {
  const MB = 1024 * 1024;
  const pdf = (bytes) => async () => new Response('%PDF-1.7', { headers: { 'content-type': 'application/pdf', 'content-length': String(bytes) } });
  const pdfTextImpl = async () => 'text';
  assert.deepEqual(await fetchPageText('https://mospi.gov.in/a.pdf', { fetchImpl: pdf(20 * MB), pdfTextImpl }), { text: 'text' }, 'a 20 MB report is read');
  assert.deepEqual(await fetchPageText('https://mospi.gov.in/b.pdf', { fetchImpl: pdf(31 * MB), pdfTextImpl }), { error: 'too-large' });
  const page = async () => new Response('<p>x</p>', { headers: { 'content-type': 'text/html', 'content-length': String(6 * MB) } });
  assert.deepEqual(await fetchPageText('https://example.org/page', { fetchImpl: page }), { error: 'too-large' });
});

test('renderChartSvg: values from content.stats, accessible title/desc, source caption, hidden data table', () => {
  const svg = renderChartSvg({ id: 'chart2', kind: 'bars', statIds: ['s1', 's2'] }, [S1, S2]);
  assert.match(svg, /<svg role="img" aria-labelledby="pseo-chart2-title pseo-chart2-desc"/);
  assert.match(svg, /<title id="pseo-chart2-title">Key figures at a glance<\/title><desc id="pseo-chart2-desc">MSMEs selling mainly B2B: 57%; MSMEs selling mostly online: 32 per cent<\/desc>/);
  assert.equal((svg.match(/<rect /g) || []).length, 4, '2 bars, each with its track');
  assert.match(svg, /width="296" height="18" rx="4" fill="#334155"/, '57% of 520px');
  assert.match(svg, /Sources: <a href="https:\/\/icrier\.org\/pdf\/survey\.pdf"[^>]*>icrier\.org<\/a>, <a href="https:\/\/www\.example-news\.com\/s2"/);
  assert.match(svg, /<table style="position:absolute;[^"]*"><caption>Key figures at a glance<\/caption>.*<th scope="row">MSMEs selling mainly B2B<\/th><td>57%<\/td>/);
});

test('change chart: Before/After from the verified sentence', () => {
  const chart = resolveChart({ id: 'chart1', kind: 'change', statIds: ['s3'] }, [S3]);
  assert.deepEqual(chart.rows.map((r) => [r.label, r.display]), [['Before', '27%'], ['After', '39%']]);
  assert.match(renderChartSvg({ id: 'chart1', kind: 'change', statIds: ['s3'] }, [S3]), /Source: <a href="https:\/\/mospi\.gov\.in\/asuse\.pdf"/);
});

test('a spec can never inject numbers: values always come from content.stats; a stale spec renders nothing', () => {
  const tampered = { id: 'x', kind: 'bars', statIds: ['s1', 's2'], values: [99, 99] };
  assert.doesNotMatch(renderChartSvg(tampered, [S1, S2]), /99/);
  assert.equal(renderChartSvg({ id: 'x', kind: 'bars', statIds: ['s1', 's9'] }, [S1, S2]), '', 'one usable bar is not a chart');
  assert.equal(renderChartSvg({ id: 'x', kind: 'change', statIds: ['s3'] }, [{ ...S3, value: '40%' }]), '');
});

test('WordPress variant: HTML/CSS bars with width %, no <svg>', () => {
  const html = renderChartHtml({ id: 'chart2', kind: 'bars', statIds: ['s1', 's2'] }, [S1, S2]);
  assert.doesNotMatch(html, /<svg/);
  assert.match(html, /<div style="width:57%;background:#334155/);
  assert.match(html, /<strong>32 per cent<\/strong>/);
  assert.match(html, /Sources: <a href="https:\/\/icrier\.org/);
});

test('only charts built at render time are trusted by the figure hook; figureHtml from saved JSON is ignored', () => {
  const [figure] = chartFigures({ stats: [S1, S2], charts: [{ id: 'c', kind: 'bars', statIds: ['s1', 's2'], sectionIndex: 1, sectionHeading: 'Market', afterParagraph: 1 }] });
  assert.match(buildFigureHtml(figure), /<svg/);
  assert.equal(buildFigureHtml(JSON.parse(JSON.stringify(figure))), '', 'a copy from JSON is not trusted');
  assert.equal(buildFigureHtml({ figureHtml: '<script>alert(1)</script>' }), '');
});

const CONTENT = {
  meta: { title: 'B2B Lead Generation', description: 'd' },
  sections: SECTIONS.slice(0, 2),
  faq: [{ question: 'Q?', answerHtml: '<p>a</p>' }],
  conclusion: { headline: 'Conclusion', bodyHtml: '<p>c</p>' },
  cta: { headline: 'h', bodyHtml: '<p>b</p>' },
  stats: [S1, S2, S3, S4],
  charts: buildChartSpecs({ stats: [S1, S2, S3, S4], sections: SECTIONS }),
};
const ENTRY = { id: 'e1', keyword: 'b2b lead generation' };

test('every renderer places the chart in its section after the citing paragraph; WordPress gets HTML bars', () => {
  const { html } = renderStaticHtmlPage({ content: CONTENT, entry: ENTRY });
  assert.match(html, /About 57% sell B2B<sup[\s\S]*?<\/p><figure class="pseo-figure pseo-chart"[^>]*><div[^>]*>Key figures at a glance<\/div><svg/);
  assert.equal((html.match(/<svg role="img"/g) || []).length, 2);

  const wp = renderContentBodyHtml(CONTENT);
  assert.doesNotMatch(wp, /<svg/);
  assert.doesNotMatch(wp, /<[a-z]+ style="[^"]*" style="/, 'no element gets two style attributes (WordPress font-size pass)');
  assert.equal((wp.match(/class="pseo-figure pseo-chart"/g) || []).length, 2);

  const { tsxSource } = renderPageTsx({ content: CONTENT, blueprint: {}, siteProfile: {}, entry: ENTRY, slug: 's' });
  assert.match(tsxSource, /pseo-chart/);
  assert.match(tsxSource, /svg role=\\"img\\"/);
  const { code } = generateNextjsPage({ layout: { routerType: 'app', baseDir: 'app', typescript: true }, slug: 's', content: CONTENT, entry: ENTRY });
  assert.match(code, /svg role=\\"img\\"/);
});

test('no content.charts -> no chart anywhere (pages without the feature are unchanged)', () => {
  const { charts, ...noCharts } = CONTENT;
  assert.doesNotMatch(renderStaticHtmlPage({ content: noCharts, entry: ENTRY }).html, /pseo-chart/);
  assert.doesNotMatch(renderContentBodyHtml(noCharts), /pseo-chart/);
});
