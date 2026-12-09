import * as cheerio from 'cheerio';
import { getDomain } from 'tldts';
import { keywordTokens, coreTokens, jaccard } from './bulkKeywords.js';

// Lists the pages that already exist on a project's website, so "Automated
// pages" never makes a page the site already has. Sources, in order:
//   1. sitemaps: every "Sitemap:" line in robots.txt, then the usual paths
//      (/sitemap.xml, /sitemap_index.xml, /wp-sitemap.xml), following
//      sitemap indexes;
//   2. if no sitemap lists anything: a small crawl of same-site links from
//      the home page.
// Each page is described by its URL slug words, plus its <title>/<h1> when
// the crawl fetched it. Only the site's own domain is ever fetched.
// Never throws: a site that can't be read gives { pages: [], note }.

const LOG = '[pseo:site-inventory]';
const FETCH_TIMEOUT_MS = 10000;
const MAX_SITEMAPS = 30;
export const MAX_SITE_PAGES = 5000;
const MAX_CRAWL_PAGES = 150;
const USER_AGENT = 'Mozilla/5.0 (compatible; QuickSEO-SiteCheck/1.0)';
const CACHE_MS = 60 * 60 * 1000;
// The whole check (sitemaps, or the crawl) stops after this; what was found
// by then is used.
const TIME_BUDGET_MS = 90 * 1000;
const cache = new Map(); // origin -> { at, result }

// How alike a keyword and an existing page must be to count as the same page.
export const SAME_PAGE_THRESHOLD = 0.75;

const SKIP_PATH = /\.(jpg|jpeg|png|gif|webp|svg|pdf|zip|mp4|mp3|css|js|xml|ico|woff2?)$/i;
const SKIP_SEGMENTS = new Set(['tag', 'tags', 'category', 'categories', 'author', 'page', 'feed', 'wp-json', 'cart', 'checkout', 'login', 'account']);

export function siteOrigin(rawUrl) {
  if (!rawUrl) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
    return u.origin;
  } catch {
    return null;
  }
}

function sameSite(url, origin) {
  try {
    const a = new URL(url).hostname;
    const b = new URL(origin).hostname;
    return a === b || (getDomain(a) && getDomain(a) === getDomain(b));
  } catch {
    return false;
  }
}

// "/services/b2b-lead-generation-india/" → "b2b lead generation india".
// Home page and listing/utility paths give ''.
export function slugText(url) {
  let path;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    return '';
  }
  if (SKIP_PATH.test(path)) return '';
  const segments = path.split('/').filter(Boolean);
  if (!segments.length || segments.some((s) => SKIP_SEGMENTS.has(s.toLowerCase()))) return '';
  const last = segments[segments.length - 1].replace(/\.(html?|php|aspx?)$/i, '');
  if (/^\d+$/.test(last)) return '';
  return last.replace(/[-_+]+/g, ' ').trim().toLowerCase();
}

async function fetchText(url, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow', signal: controller.signal });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// → { urls, sitemaps } from one sitemap or sitemap index document.
export function parseSitemap(xml) {
  const $ = cheerio.load(xml || '', { xmlMode: true });
  const sitemaps = $('sitemapindex > sitemap > loc').map((_, el) => $(el).text().trim()).get();
  const urls = $('urlset > url > loc').map((_, el) => $(el).text().trim()).get();
  return { urls, sitemaps };
}

async function readSitemaps(origin, fetchImpl, deadline) {
  const robots = (await fetchText(`${origin}/robots.txt`, fetchImpl)) || '';
  const fromRobots = [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]);
  const queue = [...new Set([...fromRobots, `${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`, `${origin}/wp-sitemap.xml`])];
  const seen = new Set();
  const urls = new Set();
  while (queue.length && seen.size < MAX_SITEMAPS && urls.size < MAX_SITE_PAGES && Date.now() < deadline) {
    const sm = queue.shift();
    if (seen.has(sm) || !sameSite(sm, origin)) continue;
    seen.add(sm);
    const xml = await fetchText(sm, fetchImpl);
    if (!xml || !/<(urlset|sitemapindex)\b/i.test(xml)) continue;
    const parsed = parseSitemap(xml);
    for (const s of parsed.sitemaps) if (!seen.has(s)) queue.push(s);
    for (const u of parsed.urls) {
      if (urls.size >= MAX_SITE_PAGES) break;
      if (sameSite(u, origin)) urls.add(u);
    }
  }
  return [...urls];
}

async function crawl(origin, fetchImpl, deadline) {
  const pages = [];
  const seen = new Set([`${origin}/`]);
  const queue = [`${origin}/`];
  while (queue.length && pages.length < MAX_CRAWL_PAGES && Date.now() < deadline) {
    const url = queue.shift();
    const html = await fetchText(url, fetchImpl);
    if (!html) continue;
    const $ = cheerio.load(html);
    pages.push({ url, title: $('title').first().text().trim() || null, h1: $('h1').first().text().trim() || null });
    $('a[href]').each((_, el) => {
      let next;
      try {
        next = new URL($(el).attr('href'), url);
      } catch {
        return;
      }
      next.hash = '';
      next.search = '';
      const href = next.toString();
      if (!/^https?:$/.test(next.protocol) || !sameSite(href, origin) || SKIP_PATH.test(next.pathname) || seen.has(href)) return;
      seen.add(href);
      if (seen.size < MAX_CRAWL_PAGES * 4) queue.push(href);
    });
  }
  return pages;
}

// → { pages: [{ url, text }], source: 'sitemap'|'crawl'|'none', note }
export async function listSitePages(rawUrl, { fetchImpl = globalThis.fetch, useCache = true } = {}) {
  const origin = siteOrigin(rawUrl);
  if (!origin) return { pages: [], source: 'none', note: 'This project has no website address, so existing pages could not be checked.' };
  const hit = cache.get(origin);
  if (useCache && hit && Date.now() - hit.at < CACHE_MS) return hit.result;

  let result;
  const sitemapUrls = await readSitemaps(origin, fetchImpl, Date.now() + TIME_BUDGET_MS);
  if (sitemapUrls.length) {
    const pages = sitemapUrls.map((url) => ({ url, text: slugText(url) })).filter((p) => p.text);
    result = { pages, source: 'sitemap', note: null };
  } else {
    const crawled = await crawl(origin, fetchImpl, Date.now() + TIME_BUDGET_MS);
    const pages = crawled
      .map((p) => ({ url: p.url, text: [slugText(p.url), p.h1, p.title].filter(Boolean).join(' | ') }))
      .filter((p) => p.text);
    result = {
      pages,
      source: crawled.length ? 'crawl' : 'none',
      note: crawled.length ? null : 'Your website could not be read, so keywords were not checked against its existing pages.',
    };
  }
  console.log(`${LOG} ${origin} — ${result.pages.length} page(s) from ${result.source}`);
  cache.set(origin, { at: Date.now(), result });
  return result;
}

// Each part of a page's text ("slug | h1 | title") is compared on its own.
function pageVariants(page) {
  return String(page.text || '')
    .split('|')
    .map((t) => coreTokens(keywordTokens(t)))
    .filter((t) => t.length);
}

// Keywords the site already has a page for. A keyword matches a page when
// its main words and the page's slug/title words overlap at least
// SAME_PAGE_THRESHOLD, or when every main word of a 2+-word keyword appears
// in a page's slug/title that has at most one extra word.
// Never removes a keyword: a match is flagged for the user to decide
// (item.flag = { reason: 'already-on-site', similarTo: url }; an earlier
// near-duplicate flag is kept). → { items, flagged: count }
export function flagKeywordsOnSite(items, pages) {
  const indexed = (pages || []).map((p) => ({ url: p.url, variants: pageVariants(p) })).filter((p) => p.variants.length);
  const kept = [];
  let flagged = 0;
  for (const item of items || []) {
    const core = coreTokens(keywordTokens(item.keyword));
    const coreSet = new Set(core);
    const match = indexed.find((p) =>
      p.variants.some((v) => {
        if (jaccard(core, v) >= SAME_PAGE_THRESHOLD) return true;
        const vSet = new Set(v);
        return coreSet.size >= 2 && [...coreSet].every((t) => vSet.has(t)) && vSet.size <= coreSet.size + 1;
      })
    );
    if (match) {
      flagged++;
      kept.push(item.flag ? item : { ...item, flag: { reason: 'already-on-site', similarTo: match.url } });
    } else kept.push(item);
  }
  return { items: kept, flagged };
}

// Short phrases of existing pages, for the AI research prompt's "do not
// repeat" list.
export function sitePagePhrases(pages, max = 300) {
  return [...new Set((pages || []).map((p) => String(p.text || '').split('|')[0].trim()).filter(Boolean))].slice(0, max);
}
