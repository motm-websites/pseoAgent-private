import test from 'node:test';
import assert from 'node:assert/strict';
import { linkStatMarkers, applyStatCitations, stripStatRefs, renderDataSourcesHtml, displaySourceTitle } from './statCitations.js';
import { renderStaticHtmlPage, renderContentBodyHtml } from './staticPageRenderer.js';
import { renderPageTsx } from './renderPage.js';
import { generateNextjsPage } from './nextjsComponentGenerator.js';

const STATS = [
  { id: 's1', value: '57%', label: 'B2B share', sentence: 's', sourceUrl: 'https://icrier.org/pdf/survey.pdf', sourceTitle: 'Annual Survey of MSMEs', publishedDate: '2025-03-01' },
  // A newspaper: not on the references allowlist, must still be listed.
  { id: 's2', value: '12%', label: 'Growth', sentence: 's', sourceUrl: 'https://www.timesofindia.example/biz/story?utm_source=openai', sourceTitle: 'Business story', publishedDate: null },
];
const CONTENT = {
  meta: { title: 'B2B Lead Generation', description: 'd', primaryKeyword: 'b2b lead generation' },
  sections: [{ heading: 'Market', level: 'h2', bodyHtml: '<p>About 57% sell B2B [S1]. Growth was 12% [S2]. Unknown [S9].</p>' }],
  faq: [{ question: 'Is it growing?', answerHtml: '<p>Yes, 12% [S2].</p>' }],
  conclusion: { headline: 'Conclusion', bodyHtml: '<p>Done [S1].</p>' },
  cta: { headline: 'Talk to us', bodyHtml: '<p>b</p>' },
  references: [],
  stats: STATS,
};
const ENTRY = { id: 'e1', keyword: 'b2b lead generation' };

test('linkStatMarkers: [Sn] -> superscript link to the source; unknown markers removed', () => {
  const html = linkStatMarkers('<p>57% sell B2B [S1]. Odd [S9].</p>', STATS);
  assert.equal(html, '<p>57% sell B2B<sup class="pseo-stat-ref"><a href="https://icrier.org/pdf/survey.pdf" target="_blank" rel="noopener noreferrer nofollow" title="Annual Survey of MSMEs">[1]</a></sup>. Odd.</p>');
  assert.equal(stripStatRefs(html), '<p>57% sell B2B. Odd.</p>');
});

test('each stat is cited at most once per page: the 2nd+ marker of the same stat is dropped, in reading order', () => {
  const out = applyStatCitations({
    stats: STATS,
    sections: [
      { bodyHtml: '<p>57% sell B2B [S1].</p>' },
      { bodyHtml: '<p>Again 57% [S1] and growth 12% [S2].</p>' },
    ],
    faq: [{ answerHtml: '<p>Yes, 12% [S2]. Also 57% [S1].</p>' }],
    conclusion: { bodyHtml: '<p>Growth 12% [S2].</p>' },
  });
  const refs = (html) => (html.match(/\[(\d)\]<\/a><\/sup>/g) || []).map((m) => m[1]);
  assert.deepEqual(refs(out.sections[0].bodyHtml), ['1']);
  assert.deepEqual(refs(out.sections[1].bodyHtml), ['2'], 'S1 already cited in section 1');
  assert.equal(out.sections[1].bodyHtml.startsWith('<p>Again 57% and growth 12%<sup'), true, 'the text stays, only the marker goes');
  assert.deepEqual(refs(out.faq[0].answerHtml), []);
  assert.deepEqual(refs(out.conclusion.bodyHtml), []);
  assert.doesNotMatch(JSON.stringify(out), /\[S\d\]/);
});

test('applyStatCitations / renderDataSourcesHtml: no content.stats -> content untouched, no list', () => {
  const plain = { sections: [{ bodyHtml: '<p>[S1]</p>' }] };
  assert.equal(applyStatCitations(plain), plain);
  assert.equal(renderDataSourcesHtml(undefined), '');
  assert.equal(renderDataSourcesHtml([{ id: 's1', sourceUrl: 'http://insecure.example/x' }]), '', 'only https sources');
});

test('renderDataSourcesHtml: title, publisher domain and date; newspapers are kept (not filtered by the references allowlist)', () => {
  const html = renderDataSourcesHtml(STATS);
  assert.match(html, /<h2>Data sources<\/h2>/);
  assert.match(html, /\[1\] <a href="https:\/\/icrier\.org\/pdf\/survey\.pdf"[^>]*>Annual Survey of MSMEs<\/a> <span[^>]*>\(icrier\.org, 2025-03-01\)<\/span>/);
  assert.match(html, /\[2\] <a href="https:\/\/www\.timesofindia\.example\/biz\/story"[^>]*>Business story<\/a> <span[^>]*>\(timesofindia\.example\)<\/span>/);
});

test('renderDataSourcesHtml: stats sharing one URL are ONE entry with all their numbers; filename titles are replaced', () => {
  const PDF = 'https://indiasmeforum.org/digishaastra/assets/docs/Final-META-Report-Card-2025.pdf';
  const html = renderDataSourcesHtml([
    { id: 's1', sourceUrl: 'https://www.mospi.gov.in/factsheet.pdf', sourceTitle: 'KEY FEATURES OF ASUSE 2025', publishedDate: null },
    { id: 's2', sourceUrl: PDF, sourceTitle: 'Report Card_Final.cdr', publishedDate: null },
    { id: 's3', sourceUrl: `${PDF}?utm_source=openai`, sourceTitle: 'Report Card_Final.cdr', publishedDate: '2025-02-01' },
  ]);
  const items = html.match(/<li [\s\S]*?<\/li>/g);
  assert.equal(items.length, 2, 'two sources, not three entries');
  assert.match(items[0], /^<li id="pseo-stat-1"[^>]*>\[1\] <a [^>]*>KEY FEATURES OF ASUSE 2025<\/a>/);
  assert.match(items[1], /^<li id="pseo-stat-2"[^>]*>\[2\]\[3\] <a href="https:\/\/indiasmeforum\.org\/digishaastra\/assets\/docs\/Final-META-Report-Card-2025\.pdf"[^>]*>indiasmeforum\.org PDF report<\/a> <span[^>]*>\(indiasmeforum\.org, 2025-02-01\)<\/span>/);
  // the in-text superscript uses the same readable title
  assert.match(linkStatMarkers('<p>x [S2]</p>', [{ id: 's2', sourceUrl: PDF, sourceTitle: 'Report Card_Final.cdr' }]), /title="indiasmeforum\.org PDF report"/);
});

test('displaySourceTitle: keeps real titles, replaces file-like ones with domain + document type', () => {
  const t = (sourceTitle, url = 'https://example.org/report') => displaySourceTitle({ sourceTitle, url, domain: 'example.org' });
  assert.equal(t('Annual Survey of MSMEs in India'), 'Annual Survey of MSMEs in India');
  assert.equal(t('Report Card_Final.cdr', 'https://example.org/a.pdf'), 'example.org PDF report');
  assert.equal(t('annual-report-2025.pdf', 'https://example.org/a.pdf'), 'example.org PDF report');
  assert.equal(t('Final Draft v2'), 'example.org web page');
  assert.equal(t(''), 'example.org web page');
});

test('static HTML page: linked markers, Data sources after references, FAQ JSON-LD without [n]', () => {
  const { html } = renderStaticHtmlPage({ content: CONTENT, entry: ENTRY });
  assert.match(html, /sell B2B<sup class="pseo-stat-ref"><a href="https:\/\/icrier\.org\/pdf\/survey\.pdf"/);
  assert.doesNotMatch(html, /\[S\d\]/);
  assert.match(html, /<section class="pseo-data-sources">/);
  const faqLd = html.match(/"@type":"FAQPage"[\s\S]*?<\/script>/)[0];
  assert.match(faqLd, /"text":"Yes, 12%\."/);
});

test('WordPress body (renderContentBodyHtml): linked markers + Data sources', () => {
  const html = renderContentBodyHtml(CONTENT);
  assert.match(html, /<sup class="pseo-stat-ref">/);
  assert.match(html, /<h2>Data sources<\/h2>/);
});

test('React (renderPageTsx) and Next.js (generateNextjsPage): linked markers + Data sources', () => {
  const { tsxSource } = renderPageTsx({ content: CONTENT, blueprint: {}, siteProfile: {}, entry: ENTRY, slug: 'b2b-lead-generation' });
  assert.match(tsxSource, /pseo-stat-ref/);
  assert.match(tsxSource, /pseo-data-sources/);
  assert.doesNotMatch(tsxSource, /\[S\d\]/);
  const { code } = generateNextjsPage({ layout: { routerType: 'app', baseDir: 'app', typescript: true }, slug: 'b2b-lead-generation', content: CONTENT, entry: ENTRY });
  assert.match(code, /pseo-stat-ref/);
  assert.match(code, /pseo-data-sources/);
  assert.doesNotMatch(code, /\[S\d\]/);
});

test('every renderer: a page without content.stats renders exactly as before', () => {
  const { stats, ...noStats } = CONTENT;
  const withUndefined = { ...noStats, stats: undefined };
  const render = (content) => renderStaticHtmlPage({ content, entry: ENTRY }).html.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '');
  assert.equal(render(withUndefined), render(noStats));
  assert.doesNotMatch(render(noStats), /<section class="pseo-data-sources">|class="pseo-stat-ref"/, '(the stylesheet always carries the .pseo-data-sources rule; no section is rendered)');
  assert.doesNotMatch(renderContentBodyHtml(noStats), /pseo-data-sources|pseo-stat-ref/);
  assert.doesNotMatch(renderPageTsx({ content: noStats, blueprint: {}, siteProfile: {}, entry: ENTRY, slug: 's' }).tsxSource, /pseo-data-sources|pseo-stat-ref/);
});
