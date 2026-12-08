import test from 'node:test';
import assert from 'node:assert/strict';
import { renderStaticHtmlPage, renderContentBodyHtml, readableLinkColor, styleProseLinks } from './staticPageRenderer.js';
import { wordpressLinkColor } from './publishers/wordpressAdapter.js';
import { resolvePresentation } from './pageLayout.js';

// Shapes match a real captured revxforge.com snapshot (websiteSnapshot.js).
const SITE_PROFILE = {
  externalChrome: {
    headerHtml: null,
    navHtml: null,
    footerHtml: '<footer id="site-footer"><a href="about.html">About</a></footer>',
    stylesheetUrls: ['https://revxforge.example/assets/css/styles.css'],
    fontUrls: [],
    logoUrl: null,
    assetBaseUrl: 'https://revxforge.example',
    accentColor: '#cd3e2d',
    designTokens: {
      bodyTextColor: '#111111',
      backgroundColor: '#fafaf9',
      headingFontFamily: "'Space Grotesk', system-ui, sans-serif",
      bodyFontFamily: "'Inter', system-ui, sans-serif",
      borderRadiusHint: null,
    },
  },
};

const CONTENT = {
  meta: { title: 'B2B Revenue Benchmarks', description: 'Benchmarks.' },
  sections: [
    {
      heading: 'What are B2B revenue benchmarks?',
      level: 'h2',
      bodyHtml: '<p>See our <a href="/benchmarks.html">Revenue Benchmarks</a> and <a href="/methodology.html">benchmark methodology</a>.</p><ul><li>Pipeline coverage</li></ul><table><thead><tr><th>Dimension</th><th>Measure</th></tr></thead><tbody><tr><td>Pipeline</td><td>Coverage</td></tr></tbody></table>',
    },
    { heading: 'References', level: 'h2', bodyHtml: '<p>AI-written duplicate references.</p>' },
  ],
  faq: [{ question: 'What is pipeline coverage?', answerHtml: '<p>Ratio of pipeline to quota.</p>' }],
  conclusion: { headline: 'Conclusion', bodyHtml: '<p>Final.</p>' },
  references: [
    { title: 'State of B2B Sales Report', url: 'https://www.gartner.com/x', type: 'research' },
    { title: 'Unrelated vendor blog', url: 'https://belkins.io/blog', type: 'research' },
  ],
  cta: { headline: 'Run the diagnostic', bodyHtml: '<p>Start now.</p>', primaryActionPath: '/diagnostic.html' },
};
const ENTRY = { keyword: 'B2B revenue benchmarks' };

const page = (overrides = {}) =>
  renderStaticHtmlPage({ content: CONTENT, entry: ENTRY, companyName: 'RevXForge', siteProfile: SITE_PROFILE, canonicalUrl: null, ...overrides }).html;
const styleOf = (html) => (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || '';
const articleOf = (html) => {
  const a = html.indexOf('<main class="pseo-generated-content');
  return html.slice(a, html.indexOf('</main>', a));
};

test('static (site-wrapped): host section padding and alternating backgrounds are neutralised inside the article only', () => {
  const css = styleOf(page());
  assert.match(css, /\.pseo-generated-content section:not\(\.pseo-cta\) \{ padding: 0; background: transparent; \}/);
  assert.doesNotMatch(css, /(^|\n)\s*section\s*\{/, 'never restyles bare sections site-wide');
});

test('static: paragraph, heading, list and table spacing', () => {
  const css = styleOf(page());
  assert.match(css, /\.pseo-generated-content p \{ margin: 0 0 1\.25rem; max-width: none; color: #111111; \}/);
  assert.match(css, /\.pseo-generated-content h2 \{[^}]*margin: 3rem 0 1\.25rem;/);
  assert.match(css, /\.pseo-generated-content h3 \{[^}]*margin: 2\.25rem 0 0\.75rem;/);
  assert.match(css, /\.pseo-generated-content ul, \.pseo-generated-content ol \{ margin: 0 0 1\.25rem; padding-left: 1\.5rem; \}/);
  assert.match(css, /\.pseo-generated-content th, \.pseo-generated-content td \{ border: 1px solid color-mix\(in srgb, currentColor 18%, transparent\);/);
});

test('static: the site accent, text colour and heading font come from the captured tokens', () => {
  const css = styleOf(page());
  assert.match(css, /\.pseo-generated-content a:not\(\.pseo-cta-button\):not\(\.pseo-resource-cta-button\) \{ color: #cd3e2d; text-decoration: underline;/);
  assert.match(css, /\.pseo-generated-content li::marker \{ color: #cd3e2d; \}/);
  assert.match(css, /\.pseo-generated-content h2 \{[^}]*font-family: 'Space Grotesk', system-ui, sans-serif; color: #111111;/);
});

test('static: the article layer is the last rule set, after the host stylesheet links', () => {
  const html = page();
  assert.ok(html.indexOf('styles.css') < html.indexOf('<style>'), 'host stylesheet loads before our style block');
  const css = styleOf(html);
  assert.ok(css.lastIndexOf('pseo-references a') > css.lastIndexOf('.pseo-cta-button'), 'article layer comes last');
});

test('static: internal links from the content render as real <a> elements in the article', () => {
  const article = articleOf(page());
  assert.match(article, /<a href="\/benchmarks\.html">Revenue Benchmarks<\/a>/);
  assert.match(article, /<a href="\/methodology\.html">benchmark methodology<\/a>/);
});

test('static: references render once, visibly, as clickable links with labels; non-citable ones dropped', () => {
  const article = articleOf(page());
  assert.equal((article.match(/class="pseo-references"/g) || []).length, 1);
  assert.match(article, /<a href="https:\/\/www\.gartner\.com\/x" target="_blank" rel="noopener noreferrer nofollow">State of B2B Sales Report<\/a>/);
  assert.match(article, /\(Research\)/);
  assert.doesNotMatch(article, /belkins|AI-written duplicate references/);
  const noRefs = articleOf(page({ content: { ...CONTENT, references: undefined } }));
  assert.doesNotMatch(noRefs, /pseo-references/);
});

test('static: the host footer stays outside the article, so the link colour never reaches it', () => {
  const html = page();
  assert.ok(html.indexOf('<footer id="site-footer">') > html.indexOf('</main>'));
});

test('static (no site chrome): the standalone template gets the same spacing; links in a readable blue', () => {
  const css = styleOf(page({ siteProfile: null }));
  assert.match(css, /\.pseo-page p \{ margin: 0 0 1\.25rem; max-width: none; color: inherit; \}/);
  assert.match(css, /\.pseo-page a:not\(\.pseo-cta-button\):not\(\.pseo-resource-cta-button\) \{ color: #1d4ed8;/);
});

test('WordPress body is untouched: no style block, original inline paragraph spacing', () => {
  const body = renderContentBodyHtml(CONTENT);
  assert.doesNotMatch(body, /<style|pseo-generated-content|1\.25rem/);
  assert.match(body, /margin:0 0 0\.85rem !important;/);
});

// ---- Links must look like links on any theme ----

test('readableLinkColor: the site accent when readable on its background (4.5:1), else a readable blue for that background', () => {
  assert.equal(readableLinkColor({ accent: '#cd3e2d', background: '#fafaf9' }), '#cd3e2d');
  assert.equal(readableLinkColor({ accent: 'rgb(205, 62, 45)' }), 'rgb(205, 62, 45)');
  assert.equal(readableLinkColor({ accent: '#f97316', background: '#ffffff' }), '#1d4ed8', 'orange button colour is too light for text');
  assert.equal(readableLinkColor({ accent: '#1e293b', background: 'rgb(15, 23, 42)' }), '#93c5fd', 'dark site: a light blue');
  assert.equal(readableLinkColor({ accent: '#fbbf24', background: '#0b0b0b' }), '#fbbf24', 'a light accent is fine on a dark site');
  assert.equal(readableLinkColor({ accent: 'oklch(0.6 0.2 30)' }), '#1d4ed8', 'unparseable accent -> blue');
  assert.equal(readableLinkColor({ accent: '#cd3e2d', background: 'rgba(0, 0, 0, 0)' }), '#cd3e2d', 'transparent background counts as white');
  assert.equal(readableLinkColor(), '#1d4ed8');
});

test('static site-wrapped page: links use the readable link colour, not a too-light accent', () => {
  const light = { externalChrome: { ...SITE_PROFILE.externalChrome, accentColor: '#facc15' } };
  assert.match(styleOf(page({ siteProfile: light })), /a:not\(\.pseo-cta-button\):not\(\.pseo-resource-cta-button\) \{ color: #1d4ed8; text-decoration: underline;/);
  assert.match(styleOf(page()), /a:not\(\.pseo-cta-button\):not\(\.pseo-resource-cta-button\) \{ color: #cd3e2d; text-decoration: underline;/);
});

test('WordPress body: in-body links, references and Related pages carry an inline colour + underline; CTA buttons keep theirs', () => {
  const body = renderContentBodyHtml({
    ...CONTENT,
    relatedPages: [{ title: 'Steel Buyer Leads', path: '/steel-buyer-leads/' }],
    cta: { headline: 'Talk to us', primaryActionPath: '/contact/', actionLabel: 'Contact' },
  });
  const linked = '<a style="color:#1d4ed8;text-decoration:underline;text-underline-offset:2px;"';
  assert.ok(body.includes(`${linked} href="/benchmarks.html">Revenue Benchmarks</a>`), 'in-body internal link');
  assert.ok(body.includes(`${linked} href="/steel-buyer-leads/">Steel Buyer Leads</a>`), 'related page');
  assert.ok(body.includes(`${linked} href="https://www.gartner.com/x"`), 'reference');
  const button = /<a class="pseo-cta-button" style="([^"]*)"/.exec(body);
  assert.ok(button && !button[1].includes('underline'), 'the CTA button keeps its own style');
});

test('WordPress body with a sidebar TOC: TOC links are not restyled, prose links are', () => {
  const presentation = resolvePresentation({ content_preferences: { toc: { placement: 'left' } } }, 'wordpress', CONTENT);
  const body = renderContentBodyHtml({ ...CONTENT, presentation }, { linkColor: '#cd3e2d' });
  assert.match(body, /<nav class="pseo-toc-nav"[^>]*>.*<a href="#/s, 'TOC links unchanged');
  assert.ok(body.includes('<a style="color:#cd3e2d;text-decoration:underline;text-underline-offset:2px;" href="/benchmarks.html">'));
});

test('styleProseLinks: only anchors without a style; a colour cannot break out of the attribute', () => {
  assert.equal(styleProseLinks('<a href="/x">x</a> <a style="color:red" href="/y">y</a>', '#000'), '<a style="color:#000;text-decoration:underline;text-underline-offset:2px;" href="/x">x</a> <a style="color:red" href="/y">y</a>');
  assert.ok(!styleProseLinks('<a href="/x">x</a>', '#000"><script>').includes('<script>'));
});

test('wordpressLinkColor: the stored shell accent when readable on its background, else blue; no shell -> blue', () => {
  assert.equal(wordpressLinkColor({ siteShell: { accentColor: '#0f766e', designTokens: { backgroundColor: '#ffffff' } } }), '#0f766e');
  assert.equal(wordpressLinkColor({ siteShell: { accentColor: '#fde047' } }), '#1d4ed8');
  assert.equal(wordpressLinkColor(null), '#1d4ed8');
});
