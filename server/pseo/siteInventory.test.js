import test from 'node:test';
import assert from 'node:assert/strict';
import { slugText, parseSitemap, listSitePages, flagKeywordsOnSite, siteOrigin, sitePagePhrases } from './siteInventory.js';

test('siteOrigin accepts bare domains', () => {
  assert.equal(siteOrigin('www.motm.tech/'), 'https://www.motm.tech');
  assert.equal(siteOrigin('http://a.com/x'), 'http://a.com');
  assert.equal(siteOrigin(''), null);
});

test('slugText turns the last path segment into words and skips home/listing pages', () => {
  assert.equal(slugText('https://a.com/services/b2b-lead-generation-india/'), 'b2b lead generation india');
  assert.equal(slugText('https://a.com/blog/cold_email_tips.html'), 'cold email tips');
  assert.equal(slugText('https://a.com/'), '');
  assert.equal(slugText('https://a.com/tag/seo/'), '');
  assert.equal(slugText('https://a.com/page/2/'), '');
  assert.equal(slugText('https://a.com/logo.png'), '');
});

test('parseSitemap reads urlsets and sitemap indexes', () => {
  assert.deepEqual(parseSitemap('<urlset><url><loc> https://a.com/x </loc></url></urlset>'), { urls: ['https://a.com/x'], sitemaps: [] });
  assert.deepEqual(parseSitemap('<sitemapindex><sitemap><loc>https://a.com/post-sitemap.xml</loc></sitemap></sitemapindex>'), { urls: [], sitemaps: ['https://a.com/post-sitemap.xml'] });
});

function fakeFetch(map) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const body = map[url];
    return body == null ? { ok: false, text: async () => '' } : { ok: true, text: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('listSitePages follows robots.txt and sitemap indexes, stays on the site', async () => {
  const fetchImpl = fakeFetch({
    'https://s1.com/robots.txt': 'User-agent: *\nSitemap: https://s1.com/index.xml\n',
    'https://s1.com/index.xml': '<sitemapindex><sitemap><loc>https://s1.com/pages.xml</loc></sitemap><sitemap><loc>https://evil.com/x.xml</loc></sitemap></sitemapindex>',
    'https://s1.com/pages.xml': '<urlset><url><loc>https://s1.com/</loc></url><url><loc>https://s1.com/lead-generation-services/</loc></url><url><loc>https://other.com/seo-audit/</loc></url></urlset>',
  });
  const r = await listSitePages('s1.com', { fetchImpl, useCache: false });
  assert.equal(r.source, 'sitemap');
  assert.deepEqual(r.pages, [{ url: 'https://s1.com/lead-generation-services/', text: 'lead generation services' }]);
  assert.ok(!fetchImpl.calls.some((u) => u.includes('evil.com')));
});

test('listSitePages crawls same-site links when there is no sitemap', async () => {
  const fetchImpl = fakeFetch({
    'https://s2.com/': '<title>Home</title><a href="/about-us">About</a><a href="https://x.com/out">x</a>',
    'https://s2.com/about-us': '<title>About Us | S2</title><h1>Who we are</h1>',
  });
  const r = await listSitePages('https://s2.com', { fetchImpl, useCache: false });
  assert.equal(r.source, 'crawl');
  assert.deepEqual(r.pages.map((p) => p.url), ['https://s2.com/', 'https://s2.com/about-us']);
  assert.match(r.pages[1].text, /about us/);
});

test('listSitePages reports when the site cannot be read', async () => {
  const r = await listSitePages('https://down.com', { fetchImpl: fakeFetch({}), useCache: false });
  assert.equal(r.pages.length, 0);
  assert.ok(r.note);
});

test('flagKeywordsOnSite flags (never removes) keywords the site already has a page for', () => {
  const pages = [
    { url: 'https://a.com/services/b2b-lead-generation/', text: 'b2b lead generation' },
    { url: 'https://a.com/blog/cold-email-tips-for-sales/', text: 'cold email tips for sales' },
    { url: 'https://a.com/about-us', text: 'about us | About Us | MOTM' },
  ];
  const items = [
    { keyword: 'b2b lead generation services' },
    { keyword: 'best b2b lead generation' },
    { keyword: 'cold email tips' },
    { keyword: 'lead generation for manufacturing companies in pune' },
    { keyword: 'linkedin outreach agency' },
  ];
  const { items: out, flagged } = flagKeywordsOnSite(items, pages);
  assert.equal(out.length, items.length, 'nothing removed');
  assert.equal(flagged, 3);
  assert.deepEqual(out.filter((k) => k.flag).map((k) => k.keyword), ['b2b lead generation services', 'best b2b lead generation', 'cold email tips']);
  assert.equal(out[0].flag.reason, 'already-on-site');
  assert.equal(out[0].flag.similarTo, 'https://a.com/services/b2b-lead-generation/');
  // An earlier near-duplicate flag is kept.
  const [first] = flagKeywordsOnSite([{ keyword: 'cold email tips', flag: { reason: 'near-duplicate', similarTo: 'x' } }], pages).items;
  assert.equal(first.flag.reason, 'near-duplicate');
});

test('sitePagePhrases gives unique slug phrases', () => {
  assert.deepEqual(sitePagePhrases([{ text: 'a b | Title' }, { text: 'a b' }, { text: 'c' }]), ['a b', 'c']);
});
