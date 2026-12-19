import crypto from 'node:crypto';
import { GITHUB_API } from '../lib/githubSync.js';
import { decryptCredential } from '../lib/credentialsCrypto.js';
import { commitFilesToRepo, fetchFileText } from './publishPage.js';
import { resolvePseoOutputFolder, DEFAULT_STATIC_OUTPUT } from './publishers/githubTargetPublisher.js';
import { supabase } from '../lib/supabase.js';
import { updateEntryFields, recheckEntryLive } from './liveRecheck.js';
import { resolveSourceDeployPath, publishPlan } from './deployPath.js';
import { fetchTree } from './readSite.js';
import { detectNextjsLayout, getNextjsPagePaths } from './nextjsComponentGenerator.js';
import { checkWebsiteReachable } from './websiteReachability.js';

// Which public URL serves the pages a GitHub connection commits?
//
// A repo path doesn't say: motmultiply's deploy copies only insights/ and
// case-studies/ to the web root (any other folder is never served); quickicp's
// site doesn't serve files from its repo at all. So instead of assuming, this
// TESTS candidate URLs against real files in the folder and saves the one
// that works on the connection (config.urlPattern, "https://site/x/{slug}.html").
// Every publish and live check then uses it. If none works, the connection is
// marked 'not-serving' and pages say NOT_SERVING_MESSAGE instead of waiting
// 8 minutes for a URL that can never answer.

const LOG = '[pseo:url-check]';
export const NOT_SERVING_MESSAGE = 'Site is not serving this folder — ask a developer';
// SCRUM-159/160: the project's website address itself can't be reached (a
// typo such as "https://client.forgegrowth" with ".agency" left off). Every
// candidate URL then fails with "fetch failed", which used to be reported as
// "Site is not serving this folder" and sent people to the wrong problem.
export const UNREACHABLE_MESSAGE = "The project's website address can't be reached — fix the address, then check again";
export const PROBE_FILE = 'pseo-url-check';
// A probe page appears after the site's own rebuild: wait at least as long as
// the live check does (PSEO_LIVE_CHECK_TIMEOUT_MS, raised for slow sites).
const PROBE_WAIT_MS = Math.max(8 * 60 * 1000, Number(process.env.PSEO_LIVE_CHECK_TIMEOUT_MS) || 0);
const PROBE_INTERVAL_MS = 20 * 1000;
// Common "this folder is the web root" prefixes (Vite/Next public/, static
// site builders' output folders): the URL drops them.
const WEB_ROOT_DIRS = new Set(['public', 'static', 'dist', 'build', 'out', 'docs', 'site', 'www', 'html', 'public_html', '_site']);

// URL patterns that could serve <folder>/<slug>.html, most specific first.
export function candidatePatterns(origin, folder) {
  const dir = String(folder || '').replace(/^\/+|\/+$/g, '');
  const segs = dir ? dir.split('/') : [];
  const dirs = [dir];
  if (segs.length && WEB_ROOT_DIRS.has(segs[0].toLowerCase())) dirs.push(segs.slice(1).join('/'));
  dirs.push('');
  const out = [];
  for (const d of [...new Set(dirs)]) {
    const base = d ? `${origin}/${d}` : origin;
    out.push(`${base}/{slug}.html`, `${base}/{slug}`);
  }
  return [...new Set(out)];
}

export const urlFor = (pattern, slug) => pattern.replace('{slug}', slug);

// The text that proves a response is THIS file (a catch-all page or a
// homepage answers 200 for any path): its <title>, else its <h1>.
export function markerOf(html) {
  const pick = (re) => (String(html || '').match(re)?.[1] || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  return pick(/<title[^>]*>([\s\S]*?)<\/title>/i) || pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || null;
}

const decodeEntities = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
async function serves(url, marker, fetchImpl) {
  try {
    const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0 (pSEO URL check)' } });
    if (!res.ok) return { url, status: res.status, ok: false };
    const body = decodeEntities(await res.text());
    return { url, status: res.status, ok: body.includes(decodeEntities(marker)) };
  } catch (err) {
    return { url, status: null, ok: false, error: err.message };
  }
}

// files: [{ slug, marker }] -> { pattern, tried }. The first pattern that
// serves EVERY sampled file (right status AND the file's own title) wins:
// one file alone isn't proof, since the same slug can also be published from
// another folder that IS served (motmultiply had a page in both).
export async function findServingPattern({ origin, folder, files, fetchImpl = globalThis.fetch }) {
  const tried = [];
  for (const pattern of candidatePatterns(origin, folder)) {
    let all = true;
    for (const f of files) {
      const r = await serves(urlFor(pattern, f.slug), f.marker, fetchImpl);
      tried.push({ url: r.url, status: r.status, servesFile: r.ok });
      if (!r.ok) {
        all = false;
        break;
      }
    }
    if (all && files.length) return { pattern, tried };
  }
  return { pattern: null, tried };
}

// ---- GitHub reads (overridable in tests) ----

function githubHeaders(target) {
  return { Authorization: `Bearer ${decryptCredential(target.encrypted_credentials)}`, Accept: 'application/vnd.github+json', 'User-Agent': 'pseo-agent' };
}

async function listFolder({ owner, repo, branch, path, headers }) {
  const res = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`, { headers });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`listing ${path || '/'} failed: HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data.map((e) => ({ name: e.name, type: e.type, path: e.path })) : [];
}

const isPage = (e) => e.type === 'file' && /\.html$/i.test(e.name) && !/^(index|404)\.html$/i.test(e.name) && !e.name.startsWith(PROBE_FILE);

// Up to `limit` existing pages in `folder`, with their markers.
async function samplePages({ ctx, folder, limit, deps }) {
  const entries = (await deps.listFolder({ ...ctx, path: folder })).filter(isPage).slice(0, limit);
  const out = [];
  for (const e of entries) {
    const html = await deps.readFile({ ...ctx, path: e.path }).catch(() => null);
    const marker = markerOf(html);
    if (marker) out.push({ slug: e.name.replace(/\.html$/i, ''), marker, path: e.path });
  }
  return out;
}

// Folders at the repo root whose existing pages ARE served (shown to the team
// when the configured folder isn't), e.g. motmultiply's insights/.
async function servedFolders({ ctx, origin, deps, fetchImpl, exclude }) {
  const dirs = (await deps.listFolder({ ...ctx, path: '' })).filter((e) => e.type === 'dir' && e.name !== exclude && !e.name.startsWith('.')).slice(0, 12);
  const found = [];
  for (const d of dirs) {
    const files = await samplePages({ ctx, folder: d.path, limit: 1, deps });
    if (!files.length) continue;
    const { pattern } = await findServingPattern({ origin, folder: d.path, files, fetchImpl });
    if (pattern) found.push({ folder: d.path, pattern });
    if (found.length >= 3) break;
  }
  return found;
}

// A generated Next.js route's title (nextjsComponentGenerator.js writes
// `export const metadata = { "title": "..." }`), else its <h1>{"..."}</h1>.
export function nextRouteMarker(code) {
  const m = /"title":\s*"((?:[^"\\]|\\.)*)"/.exec(String(code || '')) || /<h1>\{"((?:[^"\\]|\\.)*)"\}<\/h1>/.exec(String(code || ''));
  if (!m) return null;
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return m[1];
  }
}

// A Next.js repo (no output folder) gets its pages as ROUTES
// (nextjsPublisher.js: <app>/pseo/<slug>/page.tsx, served at /pseo/<slug>),
// not files in a folder, so the URL is known; it is only confirmed against
// route pages already live. Never 'not-serving': a route that 404s may just
// not be built yet (slow Next.js rebuilds), so those pages keep their normal
// rebuild + live check. -> result, or null when the repo isn't Next.js.
async function checkNextjsRoutes({ ctx, origin, base, deps, fetchImpl }) {
  const paths = await deps.listTree(ctx);
  const layout = paths && detectNextjsLayout(paths);
  if (!layout) return null;
  const { filePath: fileTemplate, routePath } = getNextjsPagePaths(layout, '{slug}');
  const before = fileTemplate.split('{slug}')[0]; // e.g. src/app/pseo/
  // <before><slug>/page.tsx (App Router) or <before><slug>.tsx (Pages Router), any page extension.
  const routeRe = layout.routerType === 'app' ? /^([^/]+)\/page\.(t|j)sx?$/ : /^([^/]+)\.(t|j)sx?$/;
  const routeFiles = paths.filter((p) => p.startsWith(before) && routeRe.test(p.slice(before.length))).slice(0, 3);
  const pattern = `${origin}${routePath}`;
  const files = [];
  for (const path of routeFiles) {
    const marker = nextRouteMarker(await deps.readFile({ ...ctx, path }).catch(() => null));
    if (marker) files.push({ slug: routeRe.exec(path.slice(before.length))[1], marker, path });
  }
  const kind = { ...base, folder: before.replace(/\/$/, ''), kind: 'nextjs-route', testedFiles: files.map((f) => f.path) };
  if (!files.length) return { ...kind, status: 'unchecked', message: 'Next.js site: no route pages yet; each page is confirmed by its own live check' };
  const tried = [];
  for (const f of files) {
    const r = await serves(urlFor(pattern, f.slug), f.marker, fetchImpl);
    tried.push({ url: r.url, status: r.status, servesFile: r.ok });
    if (!r.ok) {
      return { ...kind, status: 'unchecked', tried, message: `Next.js site: ${r.url} did not answer with its page yet (a rebuild may still be running); each page is confirmed by its own live check` };
    }
  }
  return { ...kind, status: 'ok', urlPattern: pattern, tried };
}

// True when the page just published is a static file in the folder a URL
// check found unserved: only then may "not serving" skip the rebuild and the
// live check (a Next.js route or any other output never does).
export function isUnservedStaticFile(urlCheck, filePath) {
  if (urlCheck?.status !== 'not-serving' || !urlCheck.folder) return false;
  const p = String(filePath || '').replace(/^\/+/, '');
  return p.startsWith(`${urlCheck.folder}/`) && /\.html$/i.test(p) && !p.slice(urlCheck.folder.length + 1).includes('/');
}

// Finds and returns the URL pattern for a GitHub connection's pages:
// { status: 'ok', urlPattern, ... } | { status: 'not-serving', message, suggestions, ... }
// | { status: 'unchecked' } (empty folder and probing not allowed).
// Existing pages in the folder are tested first (no commit). Only an empty
// folder gets a tiny probe page committed (noindex), the candidate URLs are
// polled while the site deploys (`afterCommit` rebuilds our own VPS sites
// first), and the probe page is deleted again afterwards (kept only if that
// delete fails: `probeLeftInRepo`). `allowProbe: false` (a page publish)
// never commits a probe.
export async function checkTargetUrls({ target, project, allowProbe = true, deps = {} }) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || (() => new Date());
  const { owner, repo, branch: configBranch } = target.config || {};
  const ctx = { owner, repo, branch: configBranch || 'main', headers: deps.headers || githubHeaders(target) };
  const d = {
    listFolder: deps.listFolder || listFolder,
    readFile: deps.readFile || ((c) => fetchFileText(c.owner, c.repo, c.branch, c.path, c.headers)),
    commit: deps.commit || ((c, files, message) => commitFilesToRepo(c.owner, c.repo, c.branch, files, message, c.headers)),
    listTree: deps.listTree || ((c) => fetchTree(c.owner, c.repo, c.branch, c.headers)),
  };
  const origin = new URL(project.source_url).origin;
  const output = resolvePseoOutputFolder(target.config) || DEFAULT_STATIC_OUTPUT;
  const folder = output.repoDir;
  const base = { folder, checkedAt: now().toISOString() };

  // No output folder + a Next.js repo: pages are routes, not files here.
  if (!output.explicit) {
    const routes = await checkNextjsRoutes({ ctx, origin, base, deps: d, fetchImpl });
    if (routes) return routes;
  }

  let files = await samplePages({ ctx, folder, limit: 3, deps: d });
  let probe = null;
  let found = files.length ? await findServingPattern({ origin, folder, files, fetchImpl }) : null;

  if (!files.length && !allowProbe) {
    return { ...base, status: 'unchecked', message: 'No pages in this folder yet to check the URL with' };
  }
  let probeCleanup = {};
  if (!files.length) {
    const token = crypto.randomBytes(6).toString('hex');
    const marker = `pSEO URL check ${token}`;
    const slug = `${PROBE_FILE}-${token}`;
    probe = `${folder}/${slug}.html`;
    await d.commit(ctx, [{ path: probe, content: `<!doctype html><html><head><meta name="robots" content="noindex"><title>${marker}</title></head><body><h1>${marker}</h1></body></html>` }], 'pseo: URL check (safe to delete)');
    if (deps.afterCommit) await deps.afterCommit();
    files = [{ slug, marker }];
    const deadline = Date.now() + (deps.waitMs ?? PROBE_WAIT_MS);
    for (;;) {
      found = await findServingPattern({ origin, folder, files, fetchImpl });
      if (found.pattern || Date.now() + (deps.intervalMs ?? PROBE_INTERVAL_MS) > deadline) break;
      await sleep(deps.intervalMs ?? PROBE_INTERVAL_MS);
    }
    // The probe page has done its job: remove it from the client's repo.
    try {
      await d.commit(ctx, [{ path: probe, delete: true }], 'pseo: remove URL check page');
      probeCleanup = { probeDeleted: true };
    } catch (err) {
      console.warn(`${LOG} could not delete the probe page ${probe} (left in the repo, noindex): ${err.message}`);
      probeCleanup = { probeLeftInRepo: probe };
    }
  }

  const tested = files.map((f) => f.path || probe);
  if (found.pattern) {
    console.log(`${LOG} ${owner}/${repo} ${folder}/ is served at ${found.pattern}`);
    return { ...base, status: 'ok', urlPattern: found.pattern, testedFiles: tested, tried: found.tried.slice(-6), ...probeCleanup };
  }
  // No candidate URL got any HTTP answer at all: before calling the folder
  // "not served", make sure the site itself can be reached.
  if (found.tried.length && found.tried.every((t) => t.status == null)) {
    const reach = await (deps.checkReachable || checkWebsiteReachable)(project.source_url);
    if (!reach.ok) {
      console.warn(`${LOG} ${owner}/${repo}: ${origin} can't be reached (${reach.reason}) — folder not judged`);
      return { ...base, status: 'unreachable', site: origin, message: UNREACHABLE_MESSAGE, detail: reach.error, testedFiles: tested, tried: found.tried.slice(0, 12), ...probeCleanup };
    }
  }
  const suggestions = await servedFolders({ ctx, origin, deps: d, fetchImpl, exclude: folder }).catch(() => []);
  console.warn(`${LOG} ${owner}/${repo} ${folder}/ is not served at any of ${found.tried.length} URL(s)${suggestions.length ? `; served folders: ${suggestions.map((s) => s.folder).join(', ')}` : ''}`);
  return { ...base, status: 'not-serving', site: origin, message: NOT_SERVING_MESSAGE, testedFiles: tested, tried: found.tried.slice(0, 12), suggestions, ...probeCleanup };
}

// ---- run for a saved connection ----

// A page's slug from its saved path: pseo-pages/<slug>.html, or a Next.js
// route file <app>/pseo/<slug>/page.tsx (App Router) / pages/pseo/<slug>.tsx.
export function slugFromPagePath(pagePath) {
  const parts = String(pagePath || '').split('/').filter(Boolean);
  let last = parts.pop() || '';
  if (/^page\.(t|j)sx?$/i.test(last)) last = parts.pop() || '';
  return last.replace(/\.(html?|tsx?|jsx?)$/i, '');
}

// Pages of this connection that aren't confirmed live, re-pointed at the
// working URL pattern and re-checked (they may have been live all along at a
// URL we never checked). -> number now live.
export async function recheckPagesWithPattern({ entries, target, pattern, update, recheck }) {
  const folder = (resolvePseoOutputFolder(target.config) || DEFAULT_STATIC_OUTPUT).repoDir;
  let live = 0;
  for (const entry of entries) {
    if (!['committed', 'verification_failed'].includes(entry.generation_status)) continue;
    const checkedFolder = target.config?.urlCheck?.folder || folder;
    const mine = entry.publish_target_id ? entry.publish_target_id === target.id : String(entry.page_path || '').replace(/^\/+/, '').startsWith(`${checkedFolder}/`);
    const slug = slugFromPagePath(entry.page_path);
    if (!mine || !slug) continue;
    const url = urlFor(pattern, slug);
    await update(entry.id, { expected_url: url });
    const r = await recheck({ ...entry, expected_url: url });
    if (r?.live) live++;
  }
  return live;
}

// Checks a GitHub connection's URL and saves the result on it
// (config.urlPattern + config.urlCheck); after a working pattern is found,
// re-checks that connection's red pages with it. One check per connection at
// a time; never throws. Resolves to the result plus the connection's new
// `config` (null when nothing was saved). deps (all optional, for tests):
// { check, save(targetId, config), loadEntries(projectId), update, recheck, checkDeps }
// A 'not-serving' result with served folders -> the connection config that
// publishes into the best one (pseo-pages/ first, else the first found), or
// null. Every site gets this automatically, with no setup.
export const PREFERRED_FOLDER = 'pseo-pages';
export function switchToServedFolder(result, config) {
  if (result?.status !== 'not-serving' || !result.suggestions?.length) return null;
  const pick = result.suggestions.find((s) => s.folder === PREFERRED_FOLDER) || result.suggestions[0];
  if (!pick?.pattern) return null;
  return {
    ...config,
    pseoOutputFolder: pick.folder,
    urlPattern: pick.pattern,
    urlCheck: { ...result, status: 'ok', folder: pick.folder, urlPattern: pick.pattern, switchedFrom: result.folder },
  };
}

const running = new Map();
export function runUrlCheck({ target, project, allowProbe = true, deps: given = {} }) {
  if (target?.method !== 'github' || !project?.source_url) return Promise.resolve(null);
  if (running.has(target.id)) return running.get(target.id);
  const deps = { ...defaultRunDeps(target, project), ...given };
  const job = (async () => {
    const result = await (deps.check || checkTargetUrls)({ target, project, allowProbe, deps: deps.checkDeps });
    if (result.status === 'unchecked') return { ...result, config: null }; // nothing learned: the connection is left as it is
    const { urlPattern: _old, ...rest } = target.config || {};
    let config = { ...rest, urlCheck: result, ...(result.urlPattern ? { urlPattern: result.urlPattern } : {}) };
    // The folder isn't served, but other folders of this repo are: publish
    // into one of those instead of committing pages nobody can see.
    const switched = switchToServedFolder(result, rest);
    if (switched) {
      config = switched;
      result.urlPattern = switched.urlPattern;
      console.log(`${LOG} ${target.config?.owner}/${target.config?.repo}: ${result.folder}/ is not served — now publishing to ${switched.pseoOutputFolder}/ (${switched.urlPattern})`);
    }
    await deps.save(target.id, config);
    if (result.urlPattern) {
      const live = await recheckPagesWithPattern({ entries: await deps.loadEntries(project.id), target: { ...target, config }, pattern: result.urlPattern, update: deps.update, recheck: deps.recheck });
      result.pagesNowLive = live;
      if (live) console.log(`${LOG} ${target.config?.owner}/${target.config?.repo}: ${live} page(s) confirmed live at ${result.urlPattern}`);
    }
    return { ...result, config };
  })()
    .catch((err) => {
      console.error(`${LOG} check failed for target ${target.id}:`, err.message);
      return { status: 'error', message: `URL check failed: ${err.message}` };
    })
    .finally(() => running.delete(target.id));
  running.set(target.id, job);
  return job;
}

// The real dependencies of runUrlCheck(): the connection row, the project's
// pages, the live re-check, and a rebuild of our own VPS sites for a probe.
function defaultRunDeps(target, project) {
  return {
    save: async (id, config) => {
      const { error } = await supabase.from('lpb_pseo_publish_targets').update({ config }).eq('id', id);
      if (error) throw new Error(error.message);
    },
    loadEntries: async (projectId) => (await supabase.from('lpb_pseo_entries').select('*').eq('project_id', projectId)).data || [],
    update: (id, fields) => updateEntryFields(id, fields),
    recheck: (entry) => recheckEntryLive({ ...entry, project: { source_url: project.source_url } }),
    checkDeps: {
      afterCommit: async () => {
        const plan = publishPlan(await resolveSourceDeployPath({ project, sourceTarget: target }));
        if (plan.afterCommit) await plan.afterCommit();
      },
    },
  };
}

// Admin "Check page URLs for all connections": every GitHub connection of a
// website project, one at a time, skipping projects with an active run.
// items: [{ project, target }]; deps: { isRunActive(projectId), run({ target, project }) }
export async function checkAllConnections({ items, deps, onProgress = () => {} }) {
  const report = [];
  for (const { project, target } of items) {
    const row = { projectId: project.id, url: project.source_url, status: 'pending' };
    report.push(row);
    onProgress(report);
    if (deps.isRunActive(project.id)) {
      Object.assign(row, { status: 'skipped', detail: 'a generation run is active' });
    } else {
      const r = await deps.run({ target, project });
      if (r?.status === 'ok') {
        Object.assign(row, { status: 'done', detail: `pages served at ${r.urlPattern}${r.pagesNowLive ? `; ${r.pagesNowLive} page(s) now live` : ''}` });
      } else if (r?.status === 'not-serving') {
        const served = r.suggestions?.length ? `; folders it serves: ${r.suggestions.map((x) => `${x.folder}/`).join(', ')}` : '';
        Object.assign(row, { status: 'done', detail: `${r.message} (${r.folder}/)${served}` });
      } else {
        Object.assign(row, { status: 'failed', detail: r?.message || 'check failed' });
      }
    }
    onProgress(report);
  }
  return report;
}
