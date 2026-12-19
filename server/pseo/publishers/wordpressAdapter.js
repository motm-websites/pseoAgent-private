import { decryptCredential } from '../../lib/credentialsCrypto.js';
import { slugifyForFile, renderContentBodyHtml, pageH1, readableLinkColor } from '../staticPageRenderer.js';

// Deployment adapter — WordPress ("Final Stage: Deployment Integration").
// Lives in server/pseo/publishers/, same registry extension point as
// vercelAdapter.js/vpsAdapter.js.
//
// Unlike Vercel/VPS, this is the "the deployment provider API performs
// deployment directly" case: WordPress's own REST API (built into WP core
// since 5.6, authenticated with an Application Password — WP's own
// generated per-account credential, distinct from the account's real login
// password) both PUBLISHES and DEPLOYS the page in one call. There is no
// separate git/commit step and no separate build/host to trigger.
//
// Reuses renderContentBodyHtml()/slugifyForFile() (staticPageRenderer.js) —
// the exact same content->HTML assembly the GitHub external-target
// publisher's static-file fallback already uses — rather than a third,
// hand-copied HTML builder.

function authHeader(username, applicationPassword) {
  const basic = Buffer.from(`${username}:${applicationPassword}`).toString('base64');
  return { Authorization: `Basic ${basic}` };
}

function apiBase(siteUrl) {
  return `${String(siteUrl).replace(/\/+$/, '')}/wp-json/wp/v2`;
}

// Best-effort: finds (or creates) a WordPress category by slug and returns
// its numeric id. Used to file every PSEO post under a "Blogs" category
// (see deployToWordpressTarget() below) so the site's OWN category-based
// organization/URL structure can pick it up if the site's permalink
// structure includes %category% — this is the one part of a "/blogs/slug/"
// URL this codebase can actually influence through the REST API alone;
// whether it actually changes the resulting permalink depends entirely on
// that site's own Settings -> Permalinks configuration, which this code has
// no way to read or safely change (changing it would be a SITE-WIDE change
// affecting every existing URL on the site, not something this codebase
// should ever do automatically). Never throws and never blocks a publish —
// a category lookup/creation failure is logged and the publish proceeds
// without a category, exactly as it always did before this existed.
async function findOrCreateCategoryId({ siteUrl, headers, name, fetchImpl }) {
  const slug = slugifyForFile(name);
  try {
    const { res: lookupRes } = await fetchWithAuth(`${apiBase(siteUrl)}/categories?slug=${encodeURIComponent(slug)}`, { headers, fetchImpl });
    if (lookupRes.ok) {
      const found = await lookupRes.json();
      if (Array.isArray(found) && found.length) return found[0].id;
    }
  } catch (err) {
    console.warn(`[pseo:publish:wordpress-target] category lookup failed for "${name}" — continuing without a category: ${err.message}`);
    return null;
  }

  try {
    const { res: createRes } = await fetchWithAuth(`${apiBase(siteUrl)}/categories`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, slug }),
      fetchImpl,
    });
    if (!createRes.ok) return null;
    const created = await createRes.json();
    return created?.id ?? null;
  } catch (err) {
    console.warn(`[pseo:publish:wordpress-target] category creation failed for "${name}" — continuing without a category: ${err.message}`);
    return null;
  }
}

const MAX_REDIRECTS = 5;
// Per-hop request timeout — same AbortController pattern and order of
// magnitude already used elsewhere in this codebase for an external,
// user-supplied host (hostingDetection.js's FETCH_TIMEOUT_MS = 10000,
// liveCheck.js's FETCH_TIMEOUT_MS = 15000). Without this, a WordPress site
// that accepts the TCP connection but never responds (a firewall dropping
// packets, an overloaded/misconfigured host, a stalled reverse proxy) would
// hang the connect request indefinitely — no error, no timeout, nothing to
// ever resolve saveAndVerifyPublishTarget()'s single request/response cycle,
// which every caller (the connect UI, and the Workflow Progress page's
// targetStageState()) assumes always finishes quickly one way or the other.
const REQUEST_TIMEOUT_MS = 15000;

// Confirmed root cause of a real bug: a plain fetch() follows redirects
// automatically, and per the Fetch spec, the Authorization header is
// stripped on any cross-origin redirect hop — a scheme change (http->https)
// or a host-canonicalization change (bare-domain<->www) both count as
// cross-origin. Real WordPress sites redirect this way constantly, and
// WordPress itself additionally disables Application Passwords over plain
// HTTP by default — so a perfectly valid credential would silently arrive at
// the final destination unauthenticated, come back 401, and get reported as
// "invalid credentials" even though nothing was actually wrong with them.
//
// Fixed by following redirects manually and re-attaching the ORIGINAL
// headers (including Authorization) on every hop, explicitly — never
// relying on fetch's own automatic-redirect behavior for an authenticated
// request to a site that might redirect. Every hop must itself be https:
// (WordPress's own Application Password requirement); a redirect landing on
// a non-https URL is refused rather than silently downgrading transport
// security. Bounded at MAX_REDIRECTS to reject an excessive chain or a
// redirect loop rather than hanging indefinitely. TLS verification itself is
// never touched — this only decides which URL/headers to send, never how the
// connection is secured.
export async function fetchWithAuth(url, { headers = {}, method = 'GET', body, fetchImpl = fetch } = {}) {
  let currentUrl = url;
  let redirectCount = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error(`"${currentUrl}" is not a valid URL`);
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(`Refusing to send WordPress credentials to a non-https:// URL (${parsed.protocol}//${parsed.host})`);
    }

    const res = await fetchImpl(currentUrl, { method, headers, body, redirect: 'manual' });

    const isRedirect = res.status >= 300 && res.status < 400;
    if (!isRedirect) {
      return { res, finalUrl: currentUrl };
    }

    const location = res.headers?.get ? res.headers.get('location') : null;
    if (!location) {
      throw new Error(`WordPress returned a redirect (HTTP ${res.status}) with no Location header`);
    }
    redirectCount++;
    if (redirectCount > MAX_REDIRECTS) {
      throw new Error(`Too many redirects while contacting WordPress (stopped after ${MAX_REDIRECTS})`);
    }
    // `headers`/`method`/`body` are never mutated across iterations — the
    // exact same Authorization header (and everything else) is sent again
    // on every subsequent hop, which is the whole fix.
    currentUrl = new URL(location, currentUrl).toString();
  }
}

// Read-only — GET /users/me confirms the site really is a WordPress REST
// API, the Application Password authenticates, and reports which role the
// account has, so a token that can log in but can't actually publish is
// still correctly rejected here rather than only failing later at deploy
// time. Never creates or modifies anything.
export async function verifyWordpressTarget({ config, token, fetchImpl = fetch }) {
  const siteUrl = config?.siteUrl;
  const username = config?.username;
  if (!siteUrl) return { ok: false, error: 'A WordPress site URL is required' };
  if (!username) return { ok: false, error: 'A WordPress username is required' };
  if (!token) return { ok: false, error: 'A WordPress application password is required' };

  let parsed;
  try {
    parsed = new URL(siteUrl);
  } catch {
    return { ok: false, error: 'siteUrl is not a valid URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'WordPress site URL must use https:// — Application Passwords require it, and credentials are never sent over plain HTTP' };
  }

  let res;
  try {
    ({ res } = await fetchWithAuth(`${apiBase(siteUrl)}/users/me?context=edit`, { headers: authHeader(username, token), fetchImpl }));
  } catch (err) {
    return { ok: false, error: `Could not reach ${parsed.hostname}: ${err.message}` };
  }
  if (res.status === 401) return { ok: false, error: 'WordPress rejected this username/application password' };
  if (res.status === 404) {
    return { ok: false, error: `${parsed.hostname} does not expose the WordPress REST API at /wp-json/wp/v2 (is this actually a WordPress site?)` };
  }
  if (!res.ok) return { ok: false, error: `WordPress API error: HTTP ${res.status}` };

  const data = await res.json();
  const roles = Array.isArray(data.roles) ? data.roles : [];
  const canPublish = roles.length ? roles.some((r) => ['administrator', 'editor', 'author'].includes(r)) : true;
  if (!canPublish) {
    return { ok: false, error: `This WordPress account (roles: ${roles.join(', ') || 'none'}) does not appear to have permission to publish posts` };
  }

  return { ok: true, wpUserId: data.id, username: data.slug || username, roles };
}

// Rank Math SEO metadata mapping (generic — every WordPress target, no
// per-site branching). Reuses content.meta exactly as already generated by
// contentWriter.js (CLAUDE.md §14: blueprint.metaTitle/metaDescription/
// primaryKeyword carried through unchanged into content.meta.title/
// .description/.primaryKeyword, already persisted on generated_content) —
// no new SEO generation, no new persisted field, no duplication.
//
// Rank Math's own post-meta keys are rank_math_title / rank_math_description
// / rank_math_focus_keyword, but Rank Math does NOT register them with
// WordPress's REST API — so the `meta` object on POST /wp/v2/posts is
// silently ignored by core (WP_REST_Meta_Fields::update_value() only writes
// registered keys). It's still sent there (harmless, and effective on a site
// that registers them itself), but the values are actually persisted by
// saveRankMathMeta() below via Rank Math's own POST /rankmath/v1/updateMeta.
//
// "Never invent a fake value" — each field is included ONLY when its real
// source value is a non-empty string; a missing/null content.meta field is
// simply OMITTED, never replaced with a fallback. This also matters for
// updateMeta, which DELETES a key whose value is sent empty.
function buildRankMathMeta(content) {
  const meta = {};
  if (typeof content?.meta?.title === 'string' && content.meta.title.trim()) {
    meta.rank_math_title = content.meta.title;
  }
  if (typeof content?.meta?.description === 'string' && content.meta.description.trim()) {
    meta.rank_math_description = content.meta.description;
  }
  if (typeof content?.meta?.primaryKeyword === 'string' && content.meta.primaryKeyword.trim()) {
    // Rank Math takes several focus keywords, comma-separated, the first
    // being the main one: the page's other keywords follow it (SCRUM-147).
    const others = (Array.isArray(content.meta.secondaryKeywords) ? content.meta.secondaryKeywords : [])
      .map((k) => String(k || '').replace(/,/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    meta.rank_math_focus_keyword = [content.meta.primaryKeyword.trim(), ...others].join(',');
  }
  return meta;
}

function wpJsonBase(siteUrl) {
  return `${String(siteUrl).replace(/\/+$/, '')}/wp-json`;
}

// Persists Rank Math meta for a post through Rank Math's own REST endpoint
// (includes/rest/class-shared.php, route rankmath/v1/updateMeta: objectType,
// objectID, meta; permission = the authenticated user can edit the post).
// Returns { status: 'saved' | 'skipped' | 'failed', detail }. 'skipped' only
// when the route doesn't exist at all (Rank Math not active on this site).
async function saveRankMathMeta({ siteUrl, headers, postId, meta, fetchImpl }) {
  let res;
  try {
    ({ res } = await fetchWithAuth(`${wpJsonBase(siteUrl)}/rankmath/v1/updateMeta`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ objectType: 'post', objectID: postId, meta }),
      fetchImpl,
    }));
  } catch (err) {
    return { status: 'failed', detail: `could not reach the Rank Math endpoint: ${err.message}`, short: 'endpoint unreachable' };
  }
  if (res.ok) return { status: 'saved', detail: 'saved via rankmath/v1/updateMeta' };

  let body = null;
  try {
    body = await res.json();
  } catch {
    // non-JSON error body — the bare status is all we have
  }
  if (res.status === 404 && body?.code === 'rest_no_route') {
    return { status: 'skipped', detail: 'Rank Math REST endpoint not found on this site (Rank Math not active)' };
  }
  return { status: 'failed', detail: `rankmath/v1/updateMeta returned HTTP ${res.status}${body?.message ? `: ${body.message}` : ''}`, short: `HTTP ${res.status}` };
}

function decodeHtmlEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

const normalizeText = (s) => decodeHtmlEntities(s).replace(/\s+/g, ' ').trim();

// Pure — compares the saved Rank Math values against a page's rendered
// <head>. Returns the list of mismatches (empty = confirmed). Only checks
// fields that were actually sent; the focus keyword never appears in HTML.
export function checkRankMathInHtml(html, meta) {
  const mismatches = [];
  const head = String(html || '');
  if (meta.rank_math_title) {
    const found = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
    if (normalizeText(found || '') !== normalizeText(meta.rank_math_title)) {
      mismatches.push(`title is "${found ? normalizeText(found) : '(none)'}"`);
    }
  }
  if (meta.rank_math_description) {
    const tag = head.match(/<meta\s+[^>]*name=["']description["'][^>]*>/i)?.[0];
    const found = tag?.match(/content=["']([^"']*)["']/i)?.[1];
    if (normalizeText(found || '') !== normalizeText(meta.rank_math_description)) {
      mismatches.push(`meta description is "${found ? normalizeText(found) : '(none)'}"`);
    }
  }
  return mismatches;
}

// Best-effort read-back of the live page. Never fails the publish: a page
// cache (e.g. LiteSpeed) can legitimately serve pre-update HTML for a while,
// so a mismatch is reported as a warning, not an error.
async function readBackRankMathMeta({ pageUrl, meta, fetchImpl }) {
  if (!pageUrl || (!meta.rank_math_title && !meta.rank_math_description)) {
    return { verified: null, detail: 'nothing to read back' };
  }
  try {
    const url = new URL(pageUrl);
    url.searchParams.set('pseo_verify', String(Date.now()));
    const res = await fetchImpl(url.toString(), { headers: { 'Cache-Control': 'no-cache' } });
    if (!res.ok || typeof res.text !== 'function') {
      return { verified: null, detail: `could not read the live page back (HTTP ${res.status})` };
    }
    const mismatches = checkRankMathInHtml(await res.text(), meta);
    return mismatches.length
      ? { verified: false, detail: `live page does not show the saved SEO values yet — ${mismatches.join('; ')}` }
      : { verified: true, detail: 'live page shows the saved SEO title/description' };
  } catch (err) {
    return { verified: null, detail: `could not read the live page back: ${err.message}` };
  }
}

// Idempotent — looks up an existing post by slug first (GET ?slug=) and
// updates it in place on a republish rather than creating a duplicate, same
// "replace in place" convention as this codebase's other idempotent
// publishers (publishPage.js's injectPostIntoPostsArray()/
// insertOrReplaceRoute()). Never throws — degrades to
// { success: false, ... } on any failure, same convention as every other
// adapter here.
// Does this site's theme render a post's title as a VISIBLE <h1>? Checks up
// to two recent published posts' live pages, with HTML comments removed
// (motm.tech's theme title block is commented out), and counts the visible
// H1s that carry the post's title:
//   - post content has no title H1: one such H1 means the theme shows it;
//   - post content already has a title H1 (a page this tool published after
//     finding the theme hides titles): the theme shows it only if there is
//     a SECOND one.
// The second rule matters: once this tool adds the H1 to the body, every
// recent post has one, and ignoring those posts made the check give up
// (null) and stop adding the H1 to new pages.
// true / false, or null when it can't be determined — callers treat null as
// "leave the body unchanged". Cached per site; public reads only.
const THEME_TITLE_CACHE_TTL_MS = 30 * 60 * 1000;
const themeTitleCache = new Map();

export function visibleH1Texts(html) {
  const cleaned = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');
  return [...cleaned.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => normalizeText(m[1].replace(/<[^>]+>/g, ' ')).toLowerCase());
}

export async function themeShowsPostTitle({ siteUrl, fetchImpl = fetch, useCache = true }) {
  const key = String(siteUrl).replace(/\/+$/, '');
  const hit = useCache && themeTitleCache.get(key);
  if (hit && Date.now() - hit.at < THEME_TITLE_CACHE_TTL_MS) return hit.value;
  let value = null;
  try {
    const res = await fetchImpl(`${apiBase(siteUrl)}/posts?per_page=5&_fields=link,title,content`, { signal: AbortSignal.timeout(20000) });
    const posts = res.ok ? await res.json() : [];
    const candidates = (Array.isArray(posts) ? posts : []).filter((p) => p?.link && p?.title?.rendered).slice(0, 2);
    for (const post of candidates) {
      const page = await fetchImpl(post.link, { signal: AbortSignal.timeout(20000) });
      if (!page.ok) continue;
      const title = normalizeText(post.title.rendered.replace(/<[^>]+>/g, ' ')).toLowerCase();
      if (!title) continue;
      const hasTitle = (t) => t && t.includes(title);
      const inContent = visibleH1Texts(post.content?.rendered || '').filter(hasTitle).length;
      const onPage = visibleH1Texts(await page.text()).filter(hasTitle).length;
      value = onPage > inContent;
      break;
    }
  } catch {
    value = null;
  }
  themeTitleCache.set(key, { at: Date.now(), value });
  return value;
}

// Safety net for any WordPress theme when themeShowsPostTitle() could not
// tell (a new site with no posts yet, or its REST API/pages unreachable at
// that moment): after publishing, read the live post once and, if it shows
// no H1 with the title at all, update the post with the H1 in its body, and
// remember for this site that the theme hides titles. Never throws; returns
// true when it added the H1.
export async function addH1IfMissing({ siteUrl, headers, postId, link, title, content, linkColor, fetchImpl = fetch, logTag = '[pseo:publish:wordpress-target]' }) {
  if (!postId || !link || !title) return false;
  try {
    const page = await fetchImpl(link, { signal: AbortSignal.timeout(20000) });
    if (!page.ok) return false;
    const want = normalizeText(title).toLowerCase();
    if (visibleH1Texts(await page.text()).some((t) => t && t.includes(want))) return false;
    const body = JSON.stringify({ content: renderContentBodyHtml(content || {}, { h1Title: title, linkColor }) });
    const { res } = await fetchWithAuth(`${apiBase(siteUrl)}/posts/${postId}`, { method: 'POST', headers, body, fetchImpl });
    if (!res.ok) {
      console.warn(`${logTag} live post shows no title H1, and adding one failed: HTTP ${res.status}`);
      return false;
    }
    themeTitleCache.set(String(siteUrl).replace(/\/+$/, ''), { at: Date.now(), value: false });
    console.log(`${logTag} live post showed no title H1 — added it to the post body (theme hides post titles)`);
    return true;
  } catch (err) {
    console.warn(`${logTag} could not check the live post for a title H1: ${err.message}`);
    return false;
  }
}

// ---- Posts built with a page builder ----
// A post laid out in a page builder is rendered from the builder's own saved
// layout (Elementor, Beaver, Oxygen, Bricks ignore the content we send), or
// its layout IS the post content (Divi, WPBakery shortcodes) and an update
// would wipe it. Either way we never update a builder-built post; we say so.
// One line per builder. Signals, any one is enough:
//   meta: post meta key -> value meaning "built with it" (true = any value);
//         only seen when the site exposes that meta over REST
//   raw:  in the post's saved content (edit-context lookup)
//   html: in the live page, tied to THIS post's id where the builder allows,
//         so a builder-made header/footer on a normal post doesn't count
export const PAGE_BUILDERS = [
  { name: 'Elementor', meta: { _elementor_edit_mode: 'builder' }, html: (id) => new RegExp(`data-elementor-id=["']${id}["']`) },
  { name: 'Divi', meta: { _et_pb_use_builder: 'on' }, raw: /\[et_pb_section\b/, html: () => /<body[^>]*\bet_pb_pagebuilder_layout\b/ },
  { name: 'WPBakery', meta: { _wpb_vc_js_status: 'true' }, raw: /\[vc_row\b/ },
  { name: 'Beaver Builder', meta: { _fl_builder_enabled: true }, html: (id) => new RegExp(`\\bfl-builder-content-${id}\\b`) },
  { name: 'Oxygen', meta: { ct_builder_shortcodes: true, _ct_builder_json: true } },
  { name: 'Bricks', meta: { _bricks_editor_mode: 'bricks', _bricks_page_content_2: true } },
];

export const builderMessage = (name) => `Edited in ${name} - switch it back to the WordPress editor, then re-publish`;

function metaMatches(value, want) {
  if (value == null || value === '' || value === false || (Array.isArray(value) && !value.length)) return false;
  return want === true ? !['0', 'off', 'false'].includes(String(value)) : String(value) === want;
}

// -> the builder's name, or null. `html` is the live page (optional).
export function detectPageBuilder({ meta = null, raw = '', html = '', postId = null } = {}) {
  for (const b of PAGE_BUILDERS) {
    if (meta && Object.entries(b.meta || {}).some(([key, want]) => metaMatches(meta[key], want))) return b.name;
    if (b.raw && b.raw.test(String(raw || ''))) return b.name;
    if (b.html && postId != null && html && b.html(postId).test(String(html))) return b.name;
  }
  return null;
}

// `post`: the existing post from the edit-context slug lookup. Checks its meta
// and saved content first, then (only if those say nothing) its live page.
// Never throws; null when no builder is found or it can't tell.
export async function findPageBuilder(post, fetchImpl = fetch) {
  const fromPost = detectPageBuilder({ meta: post?.meta, raw: post?.content?.raw });
  if (fromPost || !post?.id || !post?.link) return fromPost;
  try {
    const page = await fetchImpl(post.link, { signal: AbortSignal.timeout(20000) });
    return page.ok ? detectPageBuilder({ html: await page.text(), postId: post.id }) : null;
  } catch {
    return null;
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// WordPress "texturizes" titles and headings (' -> ’, -- -> –, ... -> …):
// compare both sides with those folded back to plain characters.
function comparable(text) {
  return normalizeText(text)
    .toLowerCase()
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...');
}

// After a publish, the live page must show OUR content: the body's first H2
// and a visible H1 with the post title. Plain text checks on the whole page,
// no theme classes, so they work on any theme. A REST update can succeed
// while the old page stays live (a page builder, a page cache). The URL gets
// a unique query to get past page caches; a page that still lacks them is
// retried a few times. -> { ok: true | false | null, detail, builder };
// null = the page couldn't be read (the normal live check decides, as before).
export async function verifyLiveContent({ url, postId, bodyHtml, title, fetchImpl = fetch, sleep = wait, attempts = 3, delayMs = 15000 }) {
  const h2 = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(String(bodyHtml || ''))?.[1];
  const heading = h2 ? comparable(h2.replace(/<[^>]+>/g, ' ')) : null;
  const want = comparable(title || '');
  let detail = '';
  let builder = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let html;
    try {
      const checkUrl = new URL(url);
      checkUrl.searchParams.set('pseo_check', String(Date.now()));
      const page = await fetchImpl(checkUrl.href, { signal: AbortSignal.timeout(20000) });
      if (!page.ok) return { ok: null, detail: `HTTP ${page.status}` };
      html = await page.text();
    } catch (err) {
      return { ok: null, detail: err.message };
    }
    const missing = [];
    if (heading && !visibleText(html).includes(heading)) missing.push(`the first section "${heading}"`);
    if (want && !visibleH1Texts(html).some((t) => t && comparable(t).includes(want))) missing.push(`an H1 with the title "${title}"`);
    if (!missing.length) return { ok: true, detail: 'new content confirmed', builder: null };
    detail = `the live page does not show ${missing.join(' or ')}`;
    builder = detectPageBuilder({ html, postId });
    if (attempt < attempts) await sleep(delayMs);
  }
  return { ok: false, detail, builder };
}

function visibleText(html) {
  const cleaned = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ');
  return comparable(cleaned);
}

// The site's accent colour for links when its stored shell has one and it is
// readable on the shell's background; else a readable blue.
export function wordpressLinkColor(siteProfile) {
  const shell = siteProfile?.siteShell;
  return readableLinkColor({ accent: shell?.accentColor, background: shell?.designTokens?.backgroundColor });
}

export async function deployToWordpressTarget({ target, entry, content, siteProfile = null, fetchImpl = fetch, sleep = wait }) {
  const config = target.config || {};
  const password = decryptCredential(target.encrypted_credentials);
  const LOG = '[pseo:publish:wordpress-target]';
  const { siteUrl, username } = config;
  if (!siteUrl || !username) {
    return { success: false, provider: 'wordpress', deploymentId: null, url: null, message: 'Missing siteUrl/username configuration' };
  }
  try {
    if (new URL(siteUrl).protocol !== 'https:') {
      return { success: false, provider: 'wordpress', deploymentId: null, url: null, message: 'WordPress site URL must use https:// — refusing to send credentials over plain HTTP' };
    }
  } catch {
    return { success: false, provider: 'wordpress', deploymentId: null, url: null, message: 'siteUrl is not a valid URL' };
  }

  const slug = slugifyForFile(entry?.keyword || content?.meta?.title || 'page');
  // WordPress renders this `title` field as the post's H1 (and, absent a
  // separate SEO plugin field, its <title> tag too) — it must reliably be
  // the primary keyword/topic, the same source of truth `slug` above already
  // uses, never an AI-generated field (content.meta.title) that could drift
  // from it. Deterministic, not AI-controlled — see toTitleCase()'s own
  // comment (staticPageRenderer.js).
  const title = pageH1(entry, content?.meta?.title || 'Untitled');
  // Most themes print the post title as the page's H1; some (motm.tech) have
  // that block disabled, leaving the page with no H1 at all. Only then does
  // the body carry the H1 itself — the same text as the post title.
  const showsTitle = await themeShowsPostTitle({ siteUrl, fetchImpl });
  console.log(`${LOG} theme post-title H1 — ${showsTitle === true ? 'shown by theme' : showsTitle === false ? 'NOT shown by theme, adding H1 to the post body' : 'could not be determined, leaving the body unchanged'}`);
  const linkColor = wordpressLinkColor(siteProfile);
  const bodyHtml = renderContentBodyHtml(content || {}, { linkColor, ...(showsTitle === false ? { h1Title: title } : {}) });
  const headers = { ...authHeader(username, password), 'Content-Type': 'application/json' };

  let existingPost = null;
  try {
    const { res: lookupRes } = await fetchWithAuth(`${apiBase(siteUrl)}/posts?slug=${encodeURIComponent(slug)}&status=any&context=edit`, {
      headers,
      fetchImpl,
    });
    if (lookupRes.ok) {
      const existing = await lookupRes.json();
      if (Array.isArray(existing) && existing.length) existingPost = existing[0];
    }
  } catch (err) {
    console.warn(`${LOG} lookup-by-slug failed (continuing as a new post) — ${err.message}`);
  }
  const existingId = existingPost?.id ?? null;

  const builder = existingPost ? await findPageBuilder(existingPost, fetchImpl) : null;
  if (builder) {
    console.warn(`${LOG} post ${existingId} is built with ${builder} — not updating it`);
    // verificationFailed: not live, but not a failure that stops a run (publishEntry.js).
    return { success: false, verificationFailed: true, provider: 'wordpress', deploymentId: existingId, url: existingPost.link || null, message: `${builderMessage(builder)} (WordPress post ${existingId}).` };
  }

  const payload = { title, slug, content: bodyHtml, status: 'publish' };
  // SCRUM-162: the meta description also goes in the post excerpt. WordPress
  // core never prints a <meta name="description">; SEO plugins do, and Yoast,
  // All in One SEO, SEOPress and Rank Math all fall back to the excerpt when
  // their own field is empty, so this reaches the page on more sites.
  const excerpt = typeof content?.meta?.description === 'string' ? content.meta.description.trim() : '';
  if (excerpt) payload.excerpt = excerpt;

  // Rank Math SEO metadata (buildRankMathMeta() above) — only attached when
  // at least one real field exists, so a page with no meta.title/description/
  // primaryKeyword at all never sends an empty `meta: {}` for no reason.
  // This is purely additive to the existing payload shape above — title/
  // slug/content/status are completely unchanged by this.
  const rankMathMeta = buildRankMathMeta(content);
  if (Object.keys(rankMathMeta).length) {
    payload.meta = rankMathMeta;
  }

  // Author identity — WordPress defaults a post's author to whichever
  // account's Application Password authenticated the request (whoever
  // connected the target), never a company/brand identity. Only set the
  // author explicitly when config.authorId is configured (a real numeric
  // WordPress user id for the desired byline account, e.g. a dedicated
  // "MOTM" account) — never invented or guessed here. Omitting it preserves
  // the exact prior (default-to-authenticated-user) behavior unchanged.
  const authorId = Number(config.authorId);
  if (config.authorId && Number.isInteger(authorId) && authorId > 0) {
    payload.author = authorId;
  }

  // Best-effort category assignment under "Blogs" — see
  // findOrCreateCategoryId()'s own comment above for exactly what this can
  // and cannot guarantee about the resulting URL. Never blocks the publish:
  // any failure here is logged and the post is still created/updated
  // without a category, same as before this existed.
  try {
    const categoryId = await findOrCreateCategoryId({ siteUrl, headers, name: 'Blogs', fetchImpl });
    if (categoryId) payload.categories = [categoryId];
  } catch (err) {
    console.warn(`${LOG} category assignment failed (non-fatal, publish continues) — ${err.message}`);
  }

  // WordPress's REST API uses POST for BOTH create (/posts) and update
  // (/posts/{id}) — there is no separate PUT verb in its contract.
  const requestUrl = existingId ? `${apiBase(siteUrl)}/posts/${existingId}` : `${apiBase(siteUrl)}/posts`;
  console.log(`${LOG} ${existingId ? 'updating' : 'creating'} post — slug=${slug} site=${siteUrl}${payload.author ? ` author=${payload.author}` : ''}`);

  let res;
  try {
    ({ res } = await fetchWithAuth(requestUrl, { method: 'POST', headers, body: JSON.stringify(payload), fetchImpl }));
  } catch (err) {
    return { success: false, provider: 'wordpress', deploymentId: null, url: null, message: `Could not reach ${siteUrl}: ${err.message}` };
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errBody = await res.json();
      if (errBody?.message) detail = errBody.message;
    } catch {
      // non-JSON error body — the bare status is all we have
    }
    return { success: false, provider: 'wordpress', deploymentId: null, url: null, message: `WordPress rejected the publish request: ${detail}` };
  }

  const data = await res.json();
  // Canonical URL: prefers config.pageUrlTemplate when the operator has
  // configured one (same established pattern as vercelAdapter.js/
  // vpsAdapter.js) — this is what becomes the entry's stored live_url AND
  // what liveCheck.js independently verifies, so it must only be used when
  // it's genuinely where the site serves the content; WordPress's own
  // reported `data.link` remains the default, unchanged behavior when no
  // template is configured. Setting pageUrlTemplate here does NOT, by
  // itself, make the site actually serve the page at that path — see
  // findOrCreateCategoryId()'s comment above for what does and doesn't
  // influence that.
  const url = config.pageUrlTemplate ? config.pageUrlTemplate.replace('{slug}', slug) : data.link || null;
  const postId = data.id ?? null;
  const postMessage = existingId ? 'Updated the existing WordPress post.' : 'Created a new WordPress post.';
  if (showsTitle === null) await addH1IfMissing({ siteUrl, headers, postId, link: data.link, title, content, linkColor, fetchImpl, logTag: LOG });

  // Rank Math first, so its fields are saved even when the content check fails.
  const result = await withSeoMeta({ siteUrl, headers, postId, url, link: data.link, rankMathMeta, postMessage, fetchImpl, LOG });

  if (url) {
    const live = await verifyLiveContent({ url, postId, bodyHtml, title, fetchImpl, sleep });
    console.log(`${LOG} live content check — ${live.ok === null ? `could not read the page (${live.detail}), left to the live check` : live.detail}`);
    if (live.ok === false) {
      const why = live.builder ? builderMessage(live.builder) : 'a page cache or page builder may be serving the old page; clear it, then re-publish';
      // verificationFailed: not live, but not a failure that stops a run (publishEntry.js).
      return { ...result, success: false, verificationFailed: true, message: `${result.message} But ${live.detail} — ${why}.` };
    }
  }
  return result;
}

// The publish result, after saving the Rank Math fields when there are any.
async function withSeoMeta({ siteUrl, headers, postId, url, link, rankMathMeta, postMessage, fetchImpl, LOG }) {
  if (!Object.keys(rankMathMeta).length) {
    return { success: true, provider: 'wordpress', deploymentId: postId, url, filePath: null, message: postMessage };
  }

  // Rank Math SEO metadata never blocks the publish: the post itself is live,
  // so a failed write (e.g. a security firewall blocking updateMeta) returns
  // success with a short `warning`, which is shown on the live entry. A
  // re-publish updates the post in place and re-sends the metadata.
  const fieldNames = Object.keys(rankMathMeta).join(', ');
  if (!postId) {
    return {
      success: true,
      provider: 'wordpress',
      deploymentId: null,
      url,
      filePath: null,
      warning: 'SEO metadata not saved (Rank Math: no post ID returned).',
      message: `${postMessage} But WordPress returned no post ID, so the Rank Math SEO metadata (${fieldNames}) could not be saved.`,
    };
  }
  const saved = await saveRankMathMeta({ siteUrl, headers, postId, meta: rankMathMeta, fetchImpl });
  console.log(`${LOG} rank math metadata — postId=${postId} status=${saved.status} fields=${fieldNames} (${saved.detail})`);
  if (saved.status === 'failed') {
    return {
      success: true,
      provider: 'wordpress',
      deploymentId: postId,
      url,
      filePath: null,
      seoMeta: saved,
      warning: `SEO metadata not saved (Rank Math: ${saved.short}).`,
      message: `${postMessage} Post ${postId} is published${url ? ` at ${url}` : ''}, but its Rank Math SEO metadata (${fieldNames}) was NOT saved — ${saved.detail}. Re-publish to retry.`,
    };
  }
  if (saved.status === 'skipped') {
    // SCRUM-162: no Rank Math. Another SEO plugin may still print the
    // description (from the excerpt): check the live page, and say plainly
    // when it has none instead of reporting the page as fully fine.
    const descOnly = rankMathMeta.rank_math_description ? { rank_math_description: rankMathMeta.rank_math_description } : {};
    const readBack = await readBackRankMathMeta({ pageUrl: link || url, meta: descOnly, fetchImpl });
    console.log(`${LOG} no Rank Math — meta description read-back postId=${postId} verified=${readBack.verified} (${readBack.detail})`);
    return {
      success: true,
      provider: 'wordpress',
      deploymentId: postId,
      url,
      filePath: null,
      seoMeta: { ...saved, verified: readBack.verified, readBack: readBack.detail },
      ...(readBack.verified === false ? { warning: NO_SEO_PLUGIN_WARNING } : {}),
      message: `${postMessage} Rank Math SEO metadata not saved: ${saved.detail}.${readBack.verified === false ? ` ${NO_SEO_PLUGIN_WARNING}` : ''}`,
    };
  }

  const readBack = await readBackRankMathMeta({ pageUrl: link || url, meta: rankMathMeta, fetchImpl });
  const logFn = readBack.verified === false ? console.warn : console.log;
  logFn(`${LOG} rank math read-back — postId=${postId} verified=${readBack.verified} (${readBack.detail})`);
  return {
    success: true,
    provider: 'wordpress',
    deploymentId: postId,
    url,
    filePath: null,
    seoMeta: { ...saved, verified: readBack.verified, readBack: readBack.detail },
    // SCRUM-162: a live page that doesn't show the saved values is flagged on
    // the page row, not only buried in the publish message.
    ...(readBack.verified === false ? { warning: `SEO title/description not showing on the live page yet (${readBack.detail.replace(/^live page does not show the saved SEO values yet — /, '')}). A page cache can delay it; if it stays, Re-publish.` } : {}),
    message: `${postMessage} Rank Math SEO metadata saved (${fieldNames})${readBack.verified === false ? ` — warning: ${readBack.detail}` : ''}.`,
  };
}

export const NO_SEO_PLUGIN_WARNING =
  'No meta description on the live page: WordPress itself never adds one, and this site has no SEO plugin that does. Install Rank Math (free) on the site, then Re-publish.';

// Permanently deletes a page previously published via this WordPress
// target. This adapter never stores the created post's numeric id anywhere
// (deployToWordpressTarget()'s own `deploymentId` is returned but not
// persisted on lpb_pseo_entries) — so this re-derives it the exact same way
// deployToWordpressTarget() itself looks up an existing post before
// deciding create-vs-update: a slug lookup, using the EXACT SAME slug
// derivation (entry.keyword, falling back to the saved content's own
// meta.title) that adapter already used when it first created the post.
export async function deleteFromWordpressTarget({ target, entry, fetchImpl = fetch }) {
  const config = target.config || {};
  const password = decryptCredential(target.encrypted_credentials);
  const LOG = '[pseo:publish:wordpress-target]';
  const { siteUrl, username } = config;
  if (!siteUrl || !username) {
    return { success: false, provider: 'wordpress', message: 'Missing siteUrl/username configuration' };
  }

  const slug = slugifyForFile(entry?.keyword || entry?.generated_content?.meta?.title || 'page');
  const headers = { ...authHeader(username, password), 'Content-Type': 'application/json' };

  let existingId = null;
  try {
    const { res: lookupRes } = await fetchWithAuth(`${apiBase(siteUrl)}/posts?slug=${encodeURIComponent(slug)}&status=any&context=edit`, {
      headers,
      fetchImpl,
    });
    if (lookupRes.ok) {
      const existing = await lookupRes.json();
      if (Array.isArray(existing) && existing.length) existingId = existing[0].id;
    }
  } catch (err) {
    return { success: false, provider: 'wordpress', message: `Could not look up the post to delete: ${err.message}` };
  }

  if (existingId == null) {
    // Idempotent — no post with this slug exists (already deleted, or was
    // never actually published to WordPress in the first place), not an
    // error.
    console.log(`${LOG} delete — no post found for slug "${slug}" (already removed, or never published)`);
    return { success: true, provider: 'wordpress', removed: false, message: `No WordPress post found for slug "${slug}" — nothing to remove.` };
  }

  let res;
  try {
    // force=true bypasses WordPress's own Trash and deletes permanently —
    // this is specifically the "permanent delete" the user already
    // confirmed, not a soft trash a stray cron/plugin could later restore.
    ({ res } = await fetchWithAuth(`${apiBase(siteUrl)}/posts/${existingId}?force=true`, { method: 'DELETE', headers, fetchImpl }));
  } catch (err) {
    return { success: false, provider: 'wordpress', message: `Could not reach ${siteUrl}: ${err.message}` };
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errBody = await res.json();
      if (errBody?.message) detail = errBody.message;
    } catch {
      // non-JSON error body — the bare status is all we have
    }
    return { success: false, provider: 'wordpress', message: `WordPress rejected the delete request: ${detail}` };
  }

  console.log(`${LOG} delete — removed post id=${existingId} slug="${slug}"`);
  return { success: true, provider: 'wordpress', removed: true, message: `Permanently deleted WordPress post id ${existingId} (slug "${slug}").` };
}
