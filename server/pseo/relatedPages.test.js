import test from 'node:test';
import assert from 'node:assert/strict';
import { toPublishedPages, linkablePages, selectRelatedPages, renderRelatedPagesHtml, publishedPagePath, staleLinkMap, repairPublishedLinks } from './relatedPages.js';
import { renderContentBodyHtml, renderStaticHtmlPage } from './staticPageRenderer.js';
import { renderPageTsx } from './renderPage.js';

const ROWS = [
  { id: 'a', keyword: 'ideal customer profile template', page_path: '/ideal-customer-profile-template', live_url: 'https://acme.example/ideal-customer-profile-template', title: 'Ideal Customer Profile Template' },
  { id: 'b', keyword: 'b2b lead scoring', page_path: null, live_url: 'https://acme.example/blog/b2b-lead-scoring', title: 'B2B Lead Scoring Guide' },
  { id: 'c', keyword: 'cold email subject lines', page_path: 'pseo-pages/cold.html', live_url: 'not a url', title: null },
  { id: 'self', keyword: 'build icp list with ai', page_path: '/build-icp', live_url: null, title: 'Self' },
];

test('toPublishedPages: uses the live URL path, else page_path, skips unusable rows and the current entry', () => {
  const pages = toPublishedPages(ROWS, 'self');
  assert.deepEqual(pages.map((p) => p.path), ['/ideal-customer-profile-template', '/blog/b2b-lead-scoring']);
  assert.equal(pages[0].kind, 'article');
  assert.equal(publishedPagePath({ page_path: '//evil.example/x' }), null);
  assert.equal(publishedPagePath({ page_path: '/only-stored', live_url: null }), '/only-stored');
});

// A site with its own output folder: the repo file is pseo-pages/<slug>.html,
// the public page is /<slug> (the QuickICP 404).
const FOLDER_ROW = { id: 'q', keyword: 'automate b2b prospecting with ai tools', page_path: '/pseo-pages/how-to-automate-b2b-prospecting-with-ai-tools.html', live_url: 'https://quickicp.example/how-to-automate-b2b-prospecting-with-ai-tools', title: 'Automate Prospecting' };

test('publishedPagePath: the live URL wins over a repo page_path', () => {
  assert.equal(publishedPagePath(FOLDER_ROW), '/how-to-automate-b2b-prospecting-with-ai-tools');
  assert.deepEqual(toPublishedPages([FOLDER_ROW]).map((p) => p.path), ['/how-to-automate-b2b-prospecting-with-ai-tools']);
});

test('repairPublishedLinks: rewrites saved links and related pages from the repo path to the live path', () => {
  const map = staleLinkMap([...ROWS, FOLDER_ROW]);
  assert.deepEqual([...map], [['/pseo-pages/how-to-automate-b2b-prospecting-with-ai-tools.html', '/how-to-automate-b2b-prospecting-with-ai-tools']]);
  const saved = {
    meta: { title: 'T' },
    sections: [{ html: '<p>See <a href="/pseo-pages/how-to-automate-b2b-prospecting-with-ai-tools.html">this guide</a> and <a href="/pricing">pricing</a>.</p>' }],
    faq: [{ answer: "<a href='/pseo-pages/how-to-automate-b2b-prospecting-with-ai-tools.html#steps'>steps</a>" }],
    relatedPages: [{ title: 'Automate Prospecting', path: '/pseo-pages/how-to-automate-b2b-prospecting-with-ai-tools.html' }, { title: 'X', path: '/x' }],
  };
  const fixed = repairPublishedLinks(saved, map);
  assert.equal(fixed.sections[0].html, '<p>See <a href="/how-to-automate-b2b-prospecting-with-ai-tools">this guide</a> and <a href="/pricing">pricing</a>.</p>');
  assert.equal(fixed.faq[0].answer, "<a href='/how-to-automate-b2b-prospecting-with-ai-tools#steps'>steps</a>");
  assert.deepEqual(fixed.relatedPages.map((r) => r.path), ['/how-to-automate-b2b-prospecting-with-ai-tools', '/x']);
  assert.equal(saved.relatedPages[0].path, '/pseo-pages/how-to-automate-b2b-prospecting-with-ai-tools.html');
  const untouched = { sections: [{ html: '<a href="/pricing">p</a>' }] };
  assert.equal(repairPublishedLinks(untouched, map), untouched);
  assert.equal(repairPublishedLinks(untouched, new Map()), untouched);
});

test('linkablePages: site routes plus published pages, no duplicate paths', () => {
  const siteProfile = { existingPages: [{ path: '/', title: 'Home' }, { path: '/blog/b2b-lead-scoring', title: 'Old' }], publishedPages: toPublishedPages(ROWS, 'self') };
  assert.deepEqual(linkablePages(siteProfile).map((p) => p.path), ['/', '/blog/b2b-lead-scoring', '/ideal-customer-profile-template']);
  assert.deepEqual(linkablePages({}), []);
});

test('selectRelatedPages: closest by keyword/title overlap first, topped up to 3 when possible', () => {
  const publishedPages = [
    { path: '/x', title: 'Cold Email Templates', keyword: 'cold email' },
    { path: '/icp', title: 'Ideal Customer Profile Template', keyword: 'ideal customer profile template' },
    { path: '/y', title: 'Webinar Promotion', keyword: 'webinar promotion' },
  ];
  const related = selectRelatedPages({ keyword: 'how to build an ideal customer profile list using AI', title: null, publishedPages });
  assert.equal(related[0].path, '/icp');
  assert.equal(related.length, 3);
  assert.deepEqual(selectRelatedPages({ keyword: 'x', publishedPages: [] }), []);
});

test('renderRelatedPagesHtml: escaped links, only safe "/" paths, nothing when empty', () => {
  const html = renderRelatedPagesHtml([{ title: 'A <b>', path: '/a' }, { title: 'Bad', path: 'javascript:alert(1)' }]);
  assert.match(html, /<h2>Related pages<\/h2>/);
  assert.match(html, /<a href="\/a">A &lt;b&gt;<\/a>/);
  assert.doesNotMatch(html, /javascript/);
  assert.equal(renderRelatedPagesHtml([]), '');
});

test('renderers place the Related pages section (static body, static page, TSX page)', () => {
  const content = {
    meta: { title: 'T', description: 'd' },
    sections: [{ heading: 'One', level: 'h2', bodyHtml: '<p>x</p>' }],
    faq: [],
    conclusion: { headline: 'Conclusion', bodyHtml: '<p>c</p>' },
    cta: { headline: 'h', bodyHtml: '<p>b</p>' },
    relatedPages: [{ title: 'Ideal Customer Profile Template', path: '/icp' }],
  };
  assert.match(renderContentBodyHtml(content), /pseo-related-pages[\s\S]*href="\/icp"/);
  assert.match(JSON.stringify(renderStaticHtmlPage({ content, entry: { keyword: 'k' }, companyName: 'Acme' })), /Related pages/);
  const tsx = renderPageTsx({ content, blueprint: {}, siteProfile: {}, entry: { keyword: 'k' }, slug: 'k', companyName: 'Acme' });
  assert.match(JSON.stringify(tsx), /Related pages/);
});
