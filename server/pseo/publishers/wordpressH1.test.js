import test from 'node:test';
import assert from 'node:assert/strict';
import { themeShowsPostTitle, visibleH1Texts, addH1IfMissing } from './wordpressAdapter.js';
import { renderContentBodyHtml } from '../staticPageRenderer.js';
import { resolvePresentation } from '../pageLayout.js';

const CONTENT = { meta: { title: 'How Can X Grow?' }, sections: [{ heading: 'First', level: 'h2', bodyHtml: '<p>a</p>' }], cta: { headline: 'Talk', primaryActionPath: '/contact/' } };

// Fake WordPress: one post with no H1 in its content; `pageHtml` is what its live page returns.
function fakeSite(pageHtml, postContent = '<p>body</p>') {
  return async (url) => {
    if (url.includes('/wp-json/wp/v2/posts')) return { ok: true, json: async () => [{ link: 'https://s.example/p/', title: { rendered: 'Warm Leads &amp; Cold Leads' }, content: { rendered: postContent } }] };
    return { ok: true, text: async () => pageHtml };
  };
}

test('theme detection: title in a visible H1 → true; only inside an HTML comment (motm.tech) → false; no posts / errors → null', async () => {
  assert.equal(await themeShowsPostTitle({ siteUrl: 'https://a.example', fetchImpl: fakeSite('<h1 class="entry-title">Warm Leads &amp; Cold Leads</h1>'), useCache: false }), true);
  assert.equal(await themeShowsPostTitle({ siteUrl: 'https://b.example', fetchImpl: fakeSite('<!-- <section><h1>Warm Leads &amp; Cold Leads</h1></section> --><main>x</main>'), useCache: false }), false);
  assert.equal(await themeShowsPostTitle({ siteUrl: 'https://c.example', fetchImpl: async () => ({ ok: true, json: async () => [] }), useCache: false }), null);
  assert.equal(await themeShowsPostTitle({ siteUrl: 'https://d.example', fetchImpl: async () => { throw new Error('down'); }, useCache: false }), null);
});

test('theme detection on posts this tool already gave a body H1: one visible title H1 → theme hides titles; two → theme shows them', async () => {
  const bodyH1 = '<h1 class="pseo-title">Warm Leads &amp; Cold Leads</h1><p>x</p>';
  // motm.tech after its first generated posts: theme block commented out, only our body H1 is visible.
  const hides = await themeShowsPostTitle({ siteUrl: 'https://e.example', fetchImpl: fakeSite(`<!-- <h1>Warm Leads &amp; Cold Leads</h1> -->${bodyH1}`, bodyH1), useCache: false });
  assert.equal(hides, false);
  const shows = await themeShowsPostTitle({ siteUrl: 'https://f.example', fetchImpl: fakeSite(`<h1 class="entry-title">Warm Leads &amp; Cold Leads</h1>${bodyH1}`, bodyH1), useCache: false });
  assert.equal(shows, true);
});

test('visibleH1Texts drops commented-out, script and style H1s', () => {
  assert.deepEqual(visibleH1Texts('<!-- <h1>Hidden</h1> --><script>"<h1>s</h1>"</script><h1>Shown <span>Here</span></h1>'), ['shown here']);
});

test('renderContentBodyHtml: no h1Title → byte-identical to before; h1Title → exactly one H1, first in the body, escaped', () => {
  assert.equal(renderContentBodyHtml(CONTENT), renderContentBodyHtml(CONTENT, {}));
  const html = renderContentBodyHtml(CONTENT, { h1Title: 'Warm Leads <Vs> Cold Leads' });
  assert.equal((html.match(/<h1\b/g) || []).length, 1);
  assert.match(html, /^<div[^>]*>\n<h1 class="pseo-title">Warm Leads &lt;Vs&gt; Cold Leads<\/h1>\n<section class="pseo-section">/);
});

test('renderContentBodyHtml with a sidebar TOC layout: the H1 sits above the layout, not inside a column', () => {
  const presentation = resolvePresentation({ content_preferences: { toc: { placement: 'left' }, cta: { placement: 'below-toc' } } }, 'wordpress', CONTENT);
  const html = renderContentBodyHtml({ ...CONTENT, presentation }, { h1Title: 'Warm Leads Vs Cold Leads' });
  assert.equal((html.match(/<h1\b/g) || []).length, 1);
  assert.ok(html.indexOf('<h1') < html.indexOf('<div class="pseo-layout-shell"'));
  assert.ok(html.indexOf('</style>') < html.indexOf('<h1'));
});

test('addH1IfMissing: adds the H1 when the live post shows none, leaves it alone when the theme shows the title', async () => {
  const posts = [];
  const fetchFor = (pageHtml) => async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, text: async () => pageHtml };
  };
  const args = { siteUrl: 'https://g.example', headers: {}, postId: 7, link: 'https://g.example/p/', title: 'Warm Leads Vs Cold Leads', content: CONTENT };
  assert.equal(await addH1IfMissing({ ...args, fetchImpl: fetchFor('<main><h2>First</h2></main>') }), true);
  assert.equal(posts.length, 1);
  assert.match(posts[0].url, /\/wp-json\/wp\/v2\/posts\/7$/);
  assert.match(posts[0].body.content, /<h1 class="pseo-title">Warm Leads Vs Cold Leads<\/h1>/);
  assert.equal(await addH1IfMissing({ ...args, siteUrl: 'https://h.example', fetchImpl: fetchFor('<h1 class="entry-title">Warm Leads Vs Cold Leads</h1>') }), false);
  assert.equal(posts.length, 1);
});
