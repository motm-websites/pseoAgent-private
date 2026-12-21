import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { supabase } from '../lib/supabase.js';
import { sanitizeCapturedHtml, extractChromeFromDom } from './websiteSnapshot.js';

// The stored "site shell": the client site's real header, footer, page
// wrappers, head CSS, <html>/<body> attributes, favicon and analytics tag,
// captured once from a real INNER page (about/contact/services) in a headless
// browser at desktop size. Static/VPS pages are wrapped in it instead of
// re-scraping the homepage for every page (staticPageRenderer.js).
//
// Storage: lpb_projects.site_shell (jsonb, small) + lpb_site_shell_css (the
// CSS text, one row per content-hashed name). Downloaded CSS is published next
// to the pages (<folder>/_shell/<name>.css) so pages keep their styles when the
// site redeploys and its hashed CSS file names change.

const LOG = '[pseo:site-shell]';
export const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const FONT_HOST_RE = /fonts\.(googleapis|gstatic)\.com|use\.typekit\.net|fonts\.adobe\.com/i;
const MAX_CSS_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_CSS_BYTES = 8 * 1024 * 1024;
export const CSS_NAME_RE = /^[a-f0-9]{16}\.css$/;
const INNER_PAGE_PREFERENCE = [/about/i, /contact/i, /services?/i, /solutions?/i, /company|team|who-we-are/i];

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const cssName = (css) => `${sha(css).slice(0, 16)}.css`;
const abs = (url, base) => {
  try {
    return new URL(url, base).href;
  } catch {
    return null;
  }
};

// ---- headless render ----

// Rendered DOM of `url` at desktop size. CSS-in-JS libraries often insert rules
// via the CSSOM, leaving <style> tags empty: those rules are written back into
// the tag so the captured HTML carries them.
export async function renderWithBrowser(url) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: DESKTOP_VIEWPORT, userAgent: DESKTOP_UA });
    await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(800);
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('style')) {
        if (el.textContent.trim() || !el.sheet) continue;
        try {
          el.textContent = Array.from(el.sheet.cssRules).map((r) => r.cssText).join('\n');
        } catch {
          // cross-origin or unreadable sheet: leave as is
        }
      }
    });
    const colors = await page.evaluate(() => {
      // Any CSS colour (rgb, hex, oklch, ...) -> [r, g, b, alpha 0-255], via a 1x1 canvas.
      const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
      const rgb = (v) => {
        if (!v) return [];
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = 'rgba(0,0,0,0)';
        ctx.fillStyle = v;
        ctx.fillRect(0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
      };
      const visible = (v) => (rgb(v)[3] || 0) > 128;
      // A button's colour: its background, or the first colour of a gradient.
      const fill = (el) => {
        const cs = getComputedStyle(el);
        if (visible(cs.backgroundColor)) return cs.backgroundColor;
        return cs.backgroundImage.match(/(rgba?|hsla?|oklch|oklab|lch|lab)\([^)]+\)|#[0-9a-f]{3,8}\b/i)?.[0] || null;
      };
      // The brand colour: the most common saturated button colour in the header
      // (footer only if the header has none; footers carry social-icon colours).
      const accentIn = (selector) => {
        const counts = {};
        for (const el of document.querySelectorAll(selector)) {
          const c = fill(el);
          const [r, g, b] = rgb(c);
          if (!visible(c) || Math.max(r, g, b) - Math.min(r, g, b) < 60) continue;
          const key = `rgb(${r}, ${g}, ${b})`;
          counts[key] = (counts[key] || 0) + 1;
        }
        return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
      };
      const accent = accentIn('header a, header button, nav a, nav button') || accentIn('footer a, footer button');
      // What page content sits on: the nearest visible background above <main>
      // (dark themes included), and the site's default text colour and fonts.
      const main = document.querySelector('main') || document.body;
      let background = null;
      for (let el = main; el && !background; el = el.parentElement) {
        const bg = getComputedStyle(el).backgroundColor;
        if (visible(bg)) background = bg;
      }
      const body = getComputedStyle(document.body);
      const heading = document.querySelector('main h1, main h2, h1, h2');
      return { accent, background, text: body.color || null, bodyFont: body.fontFamily || null, headingFont: heading ? getComputedStyle(heading).fontFamily : null };
    });
    return { html: await page.content(), finalUrl: page.url(), colors };
  } finally {
    await browser.close();
  }
}

// ---- pure extraction ----

// An inner page linked from the site (about/contact/services first), so the
// shell isn't a homepage-only variant (e.g. a transparent hero header).
export function pickInnerPageUrl($, homeUrl) {
  let origin;
  try {
    origin = new URL(homeUrl).origin;
  } catch {
    return null;
  }
  const candidates = [];
  $('a[href]').each((_, el) => {
    const url = abs($(el).attr('href'), homeUrl);
    if (!url) return;
    const u = new URL(url);
    if (u.origin !== origin || u.pathname === '/' || (/\.[a-z0-9]{2,5}$/i.test(u.pathname) && !/\.html?$/i.test(u.pathname))) return;
    if (/pseo/i.test(u.pathname)) return; // one of our own generated pages, not the site's
    candidates.push(`${u.origin}${u.pathname}`);
  });
  const unique = [...new Set(candidates)];
  for (const re of INNER_PAGE_PREFERENCE) {
    const hit = unique.find((u) => re.test(new URL(u).pathname));
    if (hit) return hit;
  }
  return unique[0] || null;
}

const NOT_SITE_CHROME = 'main, article, aside, blockquote, figure, li, form, dialog, [role="dialog"]';
function topLevel($, selector) {
  return $(selector)
    .toArray()
    .filter((el) => !$(el).parents(NOT_SITE_CHROME).length);
}
// The site header: the first top-level <header> (not a card/article header),
// else role=banner, a top-level <nav>, or a header-like id/class.
function pickHeader($) {
  return topLevel($, 'header')[0] || topLevel($, '[role="banner"]')[0] || topLevel($, 'body nav')[0] || topLevel($, '#header, .site-header, .header, .navbar')[0] || null;
}
// The site footer: the LAST top-level <footer> (cards and quotes have footers too).
function pickFooter($) {
  const last = (list) => list[list.length - 1] || null;
  return last(topLevel($, 'footer')) || last(topLevel($, '[role="contentinfo"]')) || last(topLevel($, '#footer, .site-footer, .footer'));
}

// Classes that identify the captured page itself (e.g. dealergtm's
// <html class="page-about">, WordPress's "page-id-12 single"): copied onto a
// pSEO page they switch on CSS written for that one page (resets that strip
// list bullets and margins from our content).
const PAGE_CLASS_RE = /^(page|post|postid|page-id|page-template|single|archive|category|tag|home|blog|error404|search|template)(-|$)/i;
function safeAttrs(attribs = {}, { drop = [] } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(attribs)) {
    if (/^on/i.test(k) || drop.includes(k.toLowerCase())) continue;
    out[k] = k === 'class' ? v.split(/\s+/).filter((c) => c && !PAGE_CLASS_RE.test(c)).join(' ') : v;
    if (k === 'class' && !out[k]) delete out[k];
  }
  return out;
}

// Elements that contain both header and footer, outermost first, below <body>
// (e.g. <div id="root"><div class="min-h-screen flex flex-col">): the page is
// wrapped in the same elements so the site's layout CSS still applies.
function commonWrappers($, header, footer) {
  if (!header || !footer) return [];
  const footerParents = new Set($(footer).parents().toArray());
  return $(header)
    .parents()
    .toArray()
    .filter((el) => footerParents.has(el) && !['html', 'body'].includes(el.tagName))
    .reverse()
    .map((el) => ({ tag: el.tagName, attrs: safeAttrs(el.attribs) }));
}

// CSS in document order (order matters for the cascade): linked stylesheets
// (including preload-as-style and the media="print" onload trick) and inline
// <style> blocks, except those inside the header/footer (they travel with it).
function collectHeadCss($, pageUrl, regions) {
  const items = [];
  $('link, style').each((_, el) => {
    if (regions.some((r) => r && $(el).closest(r).length) || $(el).closest('svg').length) return;
    if (el.tagName === 'style') {
      const css = $(el).text();
      if (css.trim()) items.push({ type: 'style', css, media: $(el).attr('media') || null });
      return;
    }
    const rel = ($(el).attr('rel') || '').toLowerCase().split(/\s+/);
    const isCss = rel.includes('stylesheet') || (rel.includes('preload') && ($(el).attr('as') || '').toLowerCase() === 'style');
    if (!isCss || $(el).attr('disabled') !== undefined) return;
    const href = abs($(el).attr('href'), pageUrl);
    if (!href) return;
    let media = $(el).attr('media') || null;
    if (media === 'print' && $(el).attr('onload')) media = null; // loaded as print, switched to all by JS
    items.push({ type: 'link', href, media });
  });
  return items;
}

function pickFavicon($, pageUrl) {
  const el = $('link[rel~="icon"]').first().length ? $('link[rel~="icon"]').first() : $('link[rel="shortcut icon"], link[rel~="apple-touch-icon"]').first();
  return el.length ? abs(el.attr('href'), pageUrl) : abs('/favicon.ico', pageUrl);
}

// The site's analytics tag (Google tag / GTM / GA), read from the page's raw
// HTML (not the rendered DOM, where GTM has already injected extra scripts
// that would load twice). Every other script is dropped.
const ANALYTICS_SRC_RE = /googletagmanager\.com\/(gtag\/js|gtm\.js)|google-analytics\.com\/(analytics|ga)\.js/i;
const ANALYTICS_INLINE_RE = /\bgtag\s*\(|googletagmanager\.com|GoogleAnalyticsObject/;
const MAX_INLINE_ANALYTICS = 4000;
export function extractAnalytics(rawHtml, pageUrl) {
  if (!rawHtml) return [];
  const $ = cheerio.load(rawHtml);
  const out = [];
  $('script').each((_, el) => {
    const src = $(el).attr('src');
    if (src) {
      const url = abs(src, pageUrl);
      if (url && ANALYTICS_SRC_RE.test(url)) out.push({ src: url });
      return;
    }
    const text = $(el).text().trim();
    if (text && text.length <= MAX_INLINE_ANALYTICS && ANALYTICS_INLINE_RE.test(text)) out.push({ inline: text });
  });
  return out;
}

export function extractShell($, pageUrl) {
  const header = pickHeader($);
  const footer = pickFooter($);
  return {
    pageUrl,
    origin: new URL(pageUrl).origin,
    htmlAttrs: safeAttrs($('html').get(0)?.attribs),
    // body style is dropped: a cookie banner or open menu often sets overflow:hidden there
    bodyAttrs: safeAttrs($('body').get(0)?.attribs, { drop: ['style'] }),
    wrappers: commonWrappers($, header, footer),
    headerHtml: header ? sanitizeCapturedHtml($.html(header)) : null,
    footerHtml: footer ? sanitizeCapturedHtml($.html(footer)) : null,
    head: collectHeadCss($, pageUrl, [header, footer]),
    faviconUrl: pickFavicon($, pageUrl),
  };
}

// ---- CSS download ----

// Relative url(...) and @import inside a CSS file point next to that file;
// they're made absolute so the copy works from anywhere.
export function absolutizeCssUrls(css, cssUrl) {
  const fix = (u) => (/^(data:|https?:|\/\/|#|about:)/i.test(u.trim()) ? u : abs(u.trim(), cssUrl) || u);
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (_, q, u) => `url(${q}${fix(u)}${q})`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (_, q, u) => `@import ${q}${fix(u)}${q}`);
}

async function fetchCss(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_CSS_BYTES) throw new Error(`larger than ${MAX_CSS_BYTES} bytes`);
  if (/^\s*</.test(text)) throw new Error('not CSS (got HTML)');
  return text;
}

// head items -> [{ type: 'css', name, media, inline, sourceUrl } | { type: 'link', href, media }]
// plus { name: cssText }. Inline <style> blocks stay inline (stored by name);
// downloaded files are published next to the pages. Font CSS (Google Fonts,
// Typekit) and anything that fails to download stay as links.
export async function storeHeadCss(items, { fetchImpl = globalThis.fetch, warn = () => {} } = {}) {
  const css = {};
  const head = [];
  let total = 0;
  const keep = (name, text) => {
    css[name] = text;
    total += text.length;
  };
  for (const item of items) {
    if (item.type === 'style') {
      if (total + item.css.length > MAX_TOTAL_CSS_BYTES) {
        warn('inline <style> block skipped: total CSS size limit reached');
        continue;
      }
      const name = cssName(item.css);
      keep(name, item.css);
      head.push({ type: 'css', name, media: item.media, inline: true, sourceUrl: null });
      continue;
    }
    if (FONT_HOST_RE.test(item.href)) {
      head.push({ type: 'link', href: item.href, media: item.media });
      continue;
    }
    try {
      const text = absolutizeCssUrls(await fetchCss(item.href, fetchImpl), item.href);
      if (total + text.length > MAX_TOTAL_CSS_BYTES) throw new Error('total CSS size limit reached');
      const name = cssName(text);
      keep(name, text);
      head.push({ type: 'css', name, media: item.media, inline: false, sourceUrl: item.href });
    } catch (err) {
      warn(`kept as a live link (not downloaded): ${item.href} — ${err.message}`);
      head.push({ type: 'link', href: item.href, media: item.media });
    }
  }
  return { head, css };
}

export function shellHash(shell) {
  const { capturedAt, approvedAt, hash, warnings, ...rest } = shell;
  return sha(JSON.stringify(rest)).slice(0, 16);
}

// ---- capture ----

// Values measured on the rendered page win over :root tokens: a dark theme
// or a font switched on by a class has different :root values.
export function measuredTokens(tokens, measured) {
  const out = { ...(tokens || {}) };
  if (measured?.background) out.backgroundColor = measured.background;
  if (measured?.text) out.bodyTextColor = measured.text;
  if (measured?.bodyFont) out.bodyFontFamily = measured.bodyFont;
  if (measured?.headingFont) out.headingFontFamily = measured.headingFont;
  return out;
}

export async function captureSiteShell({ sourceUrl, deps = {} }) {
  const render = deps.renderPage || renderWithBrowser;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const now = deps.now ? deps.now() : new Date();
  const warnings = [];

  const home = await render(sourceUrl);
  const homeUrl = home.finalUrl || sourceUrl;
  const innerUrl = pickInnerPageUrl(cheerio.load(home.html), homeUrl);
  if (!innerUrl) warnings.push('no inner page link found — captured from the homepage');
  const page = innerUrl ? await render(innerUrl) : home;
  const pageUrl = page.finalUrl || innerUrl || homeUrl;

  const $ = cheerio.load(page.html);
  const base = extractShell($, pageUrl);
  if (!base.headerHtml && !base.footerHtml) throw new Error(`No header or footer found on ${pageUrl}`);
  if (!base.headerHtml) warnings.push('no header found');
  if (!base.footerHtml) warnings.push('no footer found');

  // Content-area colours/fonts, same tokens the scraped path used.
  const tokens = await extractChromeFromDom($, pageUrl, fetchImpl).catch(() => null);
  let rawHtml = null;
  try {
    const res = await fetchImpl(pageUrl, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(15000) });
    if (res.ok) rawHtml = await res.text();
  } catch (err) {
    warnings.push(`analytics tag not read (raw page fetch failed: ${err.message})`);
  }
  const { head, css } = await storeHeadCss(base.head, { fetchImpl, warn: (w) => warnings.push(w) });

  const shell = {
    version: 1,
    sourceUrl,
    ...base,
    head,
    analytics: extractAnalytics(rawHtml, pageUrl),
    accentColor: page.colors?.accent || tokens?.accentColor || null, // the measured header button wins over colours found in markup (icons)
    // Colours measured on the rendered page win over :root tokens (a dark
    // theme switched on by a class has light :root values).
    designTokens: measuredTokens(tokens?.designTokens, page.colors),
    viewport: DESKTOP_VIEWPORT,
    capturedAt: now.toISOString(),
    approvedAt: null,
    warnings,
  };
  shell.hash = shellHash(shell);
  console.log(`${LOG} captured ${pageUrl} — header=${Boolean(shell.headerHtml)} footer=${Boolean(shell.footerHtml)} css=${Object.keys(css).length} analytics=${shell.analytics.length} hash=${shell.hash}`);
  return { shell, css };
}

// ---- storage ----

export async function saveSiteShell({ projectId, shell, css, db = supabase }) {
  const rows = Object.entries(css).map(([name, text]) => ({ project_id: projectId, name, css: text }));
  if (rows.length) {
    const { error } = await db.from('lpb_site_shell_css').upsert(rows, { onConflict: 'project_id,name', ignoreDuplicates: true });
    if (error) throw new Error(`saving shell CSS failed: ${error.message}`);
  }
  const { error } = await db.from('lpb_projects').update({ site_shell: shell }).eq('id', projectId);
  if (error) throw new Error(`saving site shell failed: ${error.message}`);
  // CSS no longer referenced: already-published pages keep their own copies.
  const names = Object.keys(css);
  let del = db.from('lpb_site_shell_css').delete().eq('project_id', projectId);
  if (names.length) del = del.not('name', 'in', `(${names.map((n) => `"${n}"`).join(',')})`);
  const { error: delError } = await del;
  if (delError) console.warn(`${LOG} pruning old shell CSS failed (harmless): ${delError.message}`);
}

// project.site_shell + its CSS text, or null (no shell: callers fall back to
// scraping the site as before).
export async function loadSiteShell(project, { db = supabase } = {}) {
  const shell = project?.site_shell;
  if (!shell || (!shell.headerHtml && !shell.footerHtml)) return null;
  const names = (shell.head || []).filter((h) => h.type === 'css').map((h) => h.name);
  if (!names.length) return { ...shell, css: {} };
  const { data, error } = await db.from('lpb_site_shell_css').select('name, css').eq('project_id', project.id).in('name', names);
  if (error) {
    console.warn(`${LOG} loading shell CSS failed — using the scraped header/footer instead: ${error.message}`);
    return null;
  }
  const css = Object.fromEntries((data || []).map((r) => [r.name, r.css]));
  const missing = names.filter((n) => !(n in css));
  if (missing.length) {
    console.warn(`${LOG} ${missing.length} shell CSS file(s) missing — using the scraped header/footer instead`);
    return null;
  }
  return { ...shell, css };
}

// Files to publish next to the pages: [{ path: '<dir>/_shell/<name>', content }].
export function shellCssFiles(shell, dir) {
  if (!shell) return [];
  return (shell.head || [])
    .filter((h) => h.type === 'css' && !h.inline && CSS_NAME_RE.test(h.name) && shell.css?.[h.name] != null)
    .map((h) => ({ path: `${dir ? `${dir.replace(/\/+$/, '')}/` : ''}_shell/${h.name}`, name: h.name, content: shell.css[h.name] }));
}

// ---- rendering (used by staticPageRenderer.js) ----

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function attrsHtml(attrs = {}) {
  return Object.entries(attrs)
    .filter(([k]) => /^[a-zA-Z_:][-a-zA-Z0-9_:.]*$/.test(k) && !/^on/i.test(k))
    .map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${esc(v)}"`))
    .join('');
}
const safeStyleText = (css) => String(css).replace(/<\/style/gi, '<\\/style');
const safeScriptText = (js) => String(js).replace(/<\/script/gi, '<\\/script');

// <head> markup from the shell. `cssHref(name)` gives the published URL of a
// downloaded CSS file, or null to inline it (preview, or a destination whose
// public CSS URL is unknown).
export function renderShellHead(shell, { cssHref = null, analytics = true } = {}) {
  const out = [];
  if (shell.faviconUrl) out.push(`<link rel="icon" href="${esc(shell.faviconUrl)}" />`);
  for (const item of shell.head || []) {
    const media = item.media && item.media !== 'all' ? ` media="${esc(item.media)}"` : '';
    if (item.type === 'link') {
      out.push(`<link rel="stylesheet" href="${esc(item.href)}"${media} />`);
      continue;
    }
    const href = !item.inline && cssHref ? cssHref(item.name) : null;
    if (href) out.push(`<link rel="stylesheet" href="${esc(href)}"${media} />`);
    else if (shell.css?.[item.name] != null) out.push(`<style${media}>${safeStyleText(shell.css[item.name])}</style>`);
  }
  if (analytics) {
    for (const a of shell.analytics || []) {
      out.push(a.src ? `<script async src="${esc(a.src)}"></script>` : `<script>${safeScriptText(a.inline)}</script>`);
    }
  }
  return out.join('\n');
}

export function renderShellWrappers(shell) {
  const wrappers = shell.wrappers || [];
  return {
    open: wrappers.map((w) => `<${w.tag}${attrsHtml(w.attrs)}>`).join(''),
    close: [...wrappers].reverse().map((w) => `</${w.tag}>`).join(''),
  };
}

// ---- re-render after a refresh ----

// A page was published as a static HTML file (the only kind the shell wraps):
// VPS SFTP uploads, a GitHub output folder, or the GitHub pseo-pages/ fallback.
// A project can have both a VPS upload and a GitHub repo: a page counts as
// static if either connection publishes it as a static file (each page is
// re-published through its own connection, targetChoice.js).
export function isStaticPage(entry, { deploymentTarget, sourceTarget }) {
  if (deploymentTarget?.method === 'vps' && deploymentTarget.config?.sshHost) return true;
  if (deploymentTarget?.method === 's3') return true;
  if (sourceTarget?.method !== 'github') return false;
  if (sourceTarget.config?.pseoOutputFolder) return true;
  return /\.html(\?|$)/i.test(entry.page_path || entry.expected_url || '');
}

export const REPUBLISHED_STATUSES = ['live', 'committed', 'verification_failed'];

// Re-publishes already-published static pages from their saved content with
// the current shell: no AI, no credits. One at a time; one failure doesn't
// stop the rest. `publish(entry)` is publishViaConnectedTargets() bound by the caller.
// Published static pages, including ones with no saved content: those are
// reported as skipped (splitRenderable) rather than silently left out.
export function staticPagesToRerender({ entries, deploymentTarget, sourceTarget }) {
  return entries.filter((e) => REPUBLISHED_STATUSES.includes(e.generation_status) && isStaticPage(e, { deploymentTarget, sourceTarget }));
}

// A page can only be re-rendered from saved content that has sections; an
// empty or missing generated_content would publish a blank article.
export const NO_CONTENT_REASON = 'no saved content, re-publish needed';
export function hasRenderableContent(entry) {
  const content = entry?.generated_content;
  return Boolean(content && typeof content === 'object' && Array.isArray(content.sections) && content.sections.length);
}
export function splitRenderable(pages) {
  return {
    renderable: pages.filter(hasRenderableContent),
    skipped: pages.filter((p) => !hasRenderableContent(p)).map((p) => ({ entryId: p.id, keyword: p.keyword || null, reason: NO_CONTENT_REASON })),
  };
}

export async function rerenderStaticPages({ pages, publish, logTag = LOG }) {
  const { renderable, skipped } = splitRenderable(pages);
  const failures = [];
  for (const entry of renderable) {
    try {
      await publish(entry);
    } catch (err) {
      failures.push({ entryId: entry.id, keyword: entry.keyword || null, reason: err.message });
      console.error(`${logTag} re-render failed — entryId=${entry.id}: ${err.message}`);
    }
  }
  return rerenderSummary(pages.length, failures, skipped, logTag);
}

// failures/skipped: [{ entryId, keyword, reason }]. `problems` (first 50) is
// what the admin report shows per page.
export const MAX_REPORTED_PROBLEMS = 50;
export function rerenderSummary(total, failures = [], skipped = [], logTag = LOG) {
  const done = total - failures.length - skipped.length;
  console.log(`${logTag} re-render finished — ${done} page(s) re-published, ${failures.length} failed, ${skipped.length} skipped`);
  return {
    total,
    done,
    failed: failures.length,
    skipped: skipped.length,
    failedIds: failures.map((f) => f.entryId),
    problems: [...failures, ...skipped].slice(0, MAX_REPORTED_PROBLEMS).map((p) => ({ ...p, reason: String(p.reason).slice(0, 300) })),
  };
}

// ---- automatic capture ----

// Projects whose pages can be static HTML: a VPS SFTP deployment target, or a
// GitHub source with no deployment target (static fallback or output folder;
// a React/Next.js repo just never uses its shell).
export function projectUsesShell({ deploymentTarget, sourceTarget }) {
  return (deploymentTarget?.method === 'vps' && Boolean(deploymentTarget.config?.sshHost)) || deploymentTarget?.method === 's3' || sourceTarget?.method === 'github';
}

async function readStoredShell(projectId) {
  const { data, error } = await supabase.from('lpb_projects').select('site_shell').eq('id', projectId).single();
  if (error) throw new Error(error.message);
  return data?.site_shell || null;
}

// Captures once per project (Setup, or the first static publish of a project
// with none), shared by concurrent callers. A failed capture isn't retried for
// FAILED_CAPTURE_COOLDOWN_MS, so a batch doesn't wait on it for every page.
// Never throws: null means "no shell", and callers scrape as before.
const ensuring = new Map();
const failedAt = new Map();
export const FAILED_CAPTURE_COOLDOWN_MS = 60 * 60 * 1000;
export function ensureSiteShell(project, deps = {}) {
  if (!project?.source_url) return Promise.resolve(null);
  if (ensuring.has(project.id)) return ensuring.get(project.id);
  const now = (deps.now || Date.now)();
  if (failedAt.has(project.id) && now - failedAt.get(project.id) < FAILED_CAPTURE_COOLDOWN_MS) return Promise.resolve(null);
  const job = (async () => {
    const stored = project.site_shell || (await (deps.readStoredShell || readStoredShell)(project.id));
    if (stored) return (deps.loadSiteShell || loadSiteShell)({ ...project, site_shell: stored });
    console.log(`${LOG} no stored header & footer for ${project.id} — capturing from ${project.source_url}`);
    const captured = await (deps.captureSiteShell || captureSiteShell)({ sourceUrl: project.source_url });
    await (deps.saveSiteShell || saveSiteShell)({ projectId: project.id, ...captured });
    return { ...captured.shell, css: captured.css };
  })()
    .then((shell) => {
      failedAt.delete(project.id);
      return shell;
    })
    .catch((err) => {
      failedAt.set(project.id, now);
      console.warn(`${LOG} capture for ${project.id} failed — pages use the per-page scrape: ${err.message}`);
      return null;
    })
    .finally(() => ensuring.delete(project.id));
  ensuring.set(project.id, job);
  return job;
}

// Admin "capture shells for all projects": one site at a time, capture + save
// a fresh shell, then re-render that site's published static pages from saved
// content. A project with an active run is skipped (not touched at all).
// deps: { isRunActive(id), capture, save, loadEntries(project), rerender(project, pages, shell) }
export async function captureAllShells({ projects, deps, onProgress = () => {} }) {
  const report = [];
  for (const { project, deploymentTarget, sourceTarget } of projects) {
    const row = { projectId: project.id, url: project.source_url, status: 'pending' };
    report.push(row);
    onProgress(report);
    if (deps.isRunActive(project.id)) {
      row.status = 'skipped';
      row.detail = 'a generation run is active';
      onProgress(report);
      continue;
    }
    try {
      const captured = await deps.capture({ sourceUrl: project.source_url });
      await deps.save({ projectId: project.id, ...captured });
      const pages = staticPagesToRerender({ entries: await deps.loadEntries(project), deploymentTarget, sourceTarget });
      row.pages = pages.length;
      const result = pages.length ? await deps.rerender({ ...project, site_shell: captured.shell }, pages) : { done: 0, failed: 0 };
      Object.assign(row, { status: 'done', rerendered: result.done, failed: result.failed, skipped: result.skipped || 0, problems: result.problems || [], failedIds: result.failedIds || [], warnings: captured.shell.warnings });
    } catch (err) {
      Object.assign(row, { status: 'failed', detail: err.message });
    }
    onProgress(report);
  }
  return report;
}

// ---- which shell each page was published with ----

// The hash to stamp on a page (lpb_pseo_entries.site_shell_hash) when it was
// just written as a static HTML file wrapped in the stored shell; null when
// no shell was used (no shell yet, or a React/Next.js/WordPress page).
export function shellStampFor(siteProfile, publishResult) {
  const hash = siteProfile?.siteShell?.hash;
  return hash && /\.html$/i.test(publishResult?.filePath || '') ? hash : null;
}

// Published static pages not yet on the project's current shell: never
// stamped (published before shells, or a re-render that failed) or stamped
// with an older shell. This is "Retry failed pages" — it lives in the
// database, so it survives restarts.
export function pagesNotOnCurrentShell({ entries, shellHash, deploymentTarget, sourceTarget }) {
  if (!shellHash) return [];
  return staticPagesToRerender({ entries, deploymentTarget, sourceTarget }).filter((e) => e.site_shell_hash !== shellHash);
}

// Admin "Retry failed pages": for every project with a stored shell, re-render
// its published static pages that aren't on that shell yet, from saved
// content (no AI, no credits), one site at a time. Projects with an active run
// are skipped. deps: { isRunActive(id), loadEntries(project), rerender(project, pages) }
export async function retryPagesNotOnShell({ projects, deps, onProgress = () => {} }) {
  const report = [];
  for (const { project, deploymentTarget, sourceTarget } of projects) {
    const row = { projectId: project.id, url: project.source_url, status: 'pending' };
    report.push(row);
    onProgress(report);
    if (deps.isRunActive(project.id)) {
      Object.assign(row, { status: 'skipped', detail: 'a generation run is active' });
      onProgress(report);
      continue;
    }
    try {
      const pages = pagesNotOnCurrentShell({ entries: await deps.loadEntries(project), shellHash: project.site_shell?.hash, deploymentTarget, sourceTarget });
      row.pages = pages.length;
      const result = pages.length ? await deps.rerender(project, pages) : { done: 0, failed: 0 };
      Object.assign(row, { status: 'done', rerendered: result.done, failed: result.failed, skipped: result.skipped || 0, problems: result.problems || [], retry: `${pages.length} page(s) not on the current header & footer` });
    } catch (err) {
      Object.assign(row, { status: 'failed', detail: err.message });
    }
    onProgress(report);
  }
  return report;
}
