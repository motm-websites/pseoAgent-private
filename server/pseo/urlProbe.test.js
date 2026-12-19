import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { candidatePatterns, markerOf, findServingPattern, checkTargetUrls, runUrlCheck, recheckPagesWithPattern, checkAllConnections, NOT_SERVING_MESSAGE, nextRouteMarker, isUnservedStaticFile, slugFromPagePath } from './urlProbe.js';
import { renderStaticPageFile, DEFAULT_STATIC_OUTPUT, resolvePseoOutputFolder, publishStaticBatchToGithub } from './publishers/githubTargetPublisher.js';
import { encryptCredential } from '../lib/credentialsCrypto.js';

process.env.CREDENTIALS_ENCRYPTION_KEY ||= crypto.randomBytes(32).toString('hex');
import { publishedTargetFor } from './targetChoice.js';
import { deriveStaticPageUrl } from './liveRecheck.js';
import { notServingFields, republishStaticPagesToGithub, publishViaConnectedTargets } from './publishEntry.js';

const SITE = 'https://motmultiply.com';
const page = (title) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`;

// A fake website: `routes` maps a path to the HTML it serves; anything else
// gets `fallback` (a 404, or a SPA's catch-all 200 homepage).
function site(routes, { fallback = null } = {}) {
  const calls = [];
  const impl = async (url) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (routes[path] !== undefined) return { ok: true, status: 200, text: async () => routes[path] };
    if (fallback) return { ok: true, status: 200, text: async () => fallback };
    return { ok: false, status: 404, text: async () => 'Not found' };
  };
  return { impl, calls };
}

test('candidate URLs: folder with and without .html, a web-root folder (public/) dropped, then the site root', () => {
  assert.deepEqual(candidatePatterns(SITE, 'pseo-pages'), [`${SITE}/pseo-pages/{slug}.html`, `${SITE}/pseo-pages/{slug}`, `${SITE}/{slug}.html`, `${SITE}/{slug}`]);
  assert.deepEqual(candidatePatterns(SITE, 'public/guides'), [
    `${SITE}/public/guides/{slug}.html`,
    `${SITE}/public/guides/{slug}`,
    `${SITE}/guides/{slug}.html`,
    `${SITE}/guides/{slug}`,
    `${SITE}/{slug}.html`,
    `${SITE}/{slug}`,
  ]);
  assert.equal(markerOf(page('Hello &amp; World')), 'Hello &amp; World');
  assert.equal(markerOf('<h1>Only <b>H1</b></h1>'), 'Only H1');
});

test('a URL only counts when it returns THIS file (its title), not a catch-all 200 page', async () => {
  const spa = site({}, { fallback: page('MOTM Multiply — Home') });
  const r = await findServingPattern({ origin: SITE, folder: 'pseo-pages', files: [{ slug: 'a', marker: 'Page A' }], fetchImpl: spa.impl });
  assert.equal(r.pattern, null);
  assert.equal(r.tried.length, 4);
});

test('motmultiply case: a slug also published from a served folder is not proof; every sampled page must be served', async () => {
  // a.html is served at /a.html (it also exists in pseo-pages/); b.html exists only in the misnamed folder.
  const web = site({ '/a.html': page('Page A'), '/a': page('Page A') });
  const files = [{ slug: 'a', marker: 'Page A' }, { slug: 'b', marker: 'Page B' }];
  assert.equal((await findServingPattern({ origin: SITE, folder: 'Motm-technologies-landing-page-for-ads', files, fetchImpl: web.impl })).pattern, null);
  const served = site({ '/a.html': page('Page A'), '/b.html': page('Page B') });
  assert.equal((await findServingPattern({ origin: SITE, folder: 'pseo-pages', files, fetchImpl: served.impl })).pattern, `${SITE}/{slug}.html`);
});

// A fake repo for checkTargetUrls: { 'dir/file.html': html }.
function repo(files) {
  const listFolder = async ({ path }) => {
    const prefix = path ? `${path}/` : '';
    const names = new Map();
    for (const p of Object.keys(files)) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const [first, ...more] = rest.split('/');
      names.set(first, { name: first, type: more.length ? 'dir' : 'file', path: `${prefix}${first}` });
    }
    return [...names.values()];
  };
  return { listFolder, readFile: async ({ path }) => files[path] };
}

const TARGET = (folder) => ({ id: 't1', method: 'github', config: { owner: 'motm-websites', repo: 'site', ...(folder ? { pseoOutputFolder: folder } : {}) } });
const PROJECT = { id: 'p1', source_url: `${SITE}/` };

test('existing pages in the folder are tested first (no commit): the working pattern is returned', async () => {
  const { listFolder, readFile } = repo({ 'pseo-pages/a.html': page('Page A'), 'pseo-pages/index.json': '[]' });
  const web = site({ '/a.html': page('Page A') });
  const r = await checkTargetUrls({ target: TARGET(), project: PROJECT, deps: { headers: {}, listFolder, readFile, fetchImpl: web.impl, commit: async () => assert.fail('no probe commit when pages exist') } });
  assert.equal(r.status, 'ok');
  assert.equal(r.urlPattern, `${SITE}/{slug}.html`);
  assert.deepEqual(r.testedFiles, ['pseo-pages/a.html']);
});

test('a folder the site does not serve: "not serving" with the folders it does serve (motmultiply)', async () => {
  const { listFolder, readFile } = repo({
    'Motm-technologies-landing-page-for-ads/a.html': page('Page A'),
    'insights/post.html': page('Insight Post'),
    'scripts/deploy.sh': '#!/bin/sh',
  });
  const web = site({ '/insights/post.html': page('Insight Post') });
  const r = await checkTargetUrls({ target: TARGET('Motm-technologies-landing-page-for-ads'), project: PROJECT, deps: { headers: {}, listFolder, readFile, fetchImpl: web.impl } });
  assert.equal(r.status, 'not-serving');
  assert.equal(r.message, NOT_SERVING_MESSAGE);
  assert.equal(r.message, 'Site is not serving this folder — ask a developer');
  assert.deepEqual(r.suggestions, [{ folder: 'insights', pattern: `${SITE}/insights/{slug}.html` }]);
});

test('an empty folder: a tiny noindex probe page is committed, the site rebuilt, the URLs polled until it appears, then the probe deleted', async () => {
  const { listFolder, readFile } = repo({});
  const commits = [];
  let rebuilt = 0;
  let polls = 0;
  let probe;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('.html') && path.startsWith('/pseo-pages/')) polls++;
    if (polls >= 3 && probe && path === `/pseo-pages/${probe.slug}.html`) return { ok: true, status: 200, text: async () => probe.html };
    return { ok: false, status: 404, text: async () => '' };
  };
  const r = await checkTargetUrls({
    target: TARGET(),
    project: PROJECT,
    deps: {
      headers: {},
      listFolder,
      readFile,
      fetchImpl,
      sleep: async () => {},
      intervalMs: 1,
      waitMs: 60_000,
      afterCommit: async () => rebuilt++,
      commit: async (ctx, files, message) => {
        commits.push({ files, message });
        if (!files[0].delete) probe = { slug: files[0].path.split('/').pop().replace('.html', ''), html: files[0].content };
      },
    },
  });
  assert.equal(commits.length, 2, 'the probe page, then its deletion');
  assert.deepEqual(commits[1], { files: [{ path: commits[0].files[0].path, delete: true }], message: 'pseo: remove URL check page' });
  assert.equal(r.probeDeleted, true);
  assert.match(commits[0].files[0].path, /^pseo-pages\/pseo-url-check-[0-9a-f]{12}\.html$/);
  assert.match(commits[0].files[0].content, /<meta name="robots" content="noindex">/);
  assert.equal(rebuilt, 1);
  assert.equal(r.status, 'ok');
  assert.equal(r.urlPattern, `${SITE}/pseo-pages/{slug}.html`);
});

test('saving the result: the pattern is stored on the connection and its red pages are re-checked at the new URL', async () => {
  const saved = [];
  const updates = [];
  const rechecked = [];
  const entries = [
    { id: 'red', generation_status: 'verification_failed', page_path: '/pseo-pages/how-to-x.html', expected_url: `${SITE}/how-to-x` },
    { id: 'other-conn', generation_status: 'committed', publish_target_id: 'vps-1', page_path: '/var/www/x.html' },
    { id: 'live', generation_status: 'live', page_path: '/pseo-pages/y.html' },
  ];
  const result = await runUrlCheck({
    target: TARGET(),
    project: PROJECT,
    deps: {
      check: async () => ({ status: 'ok', urlPattern: `${SITE}/{slug}.html`, folder: 'pseo-pages' }),
      save: async (id, config) => saved.push({ id, config }),
      loadEntries: async () => entries,
      update: async (id, fields) => updates.push({ id, fields }),
      recheck: async (entry) => (rechecked.push(entry.expected_url), { live: true }),
    },
  });
  assert.deepEqual(saved, [{ id: 't1', config: { owner: 'motm-websites', repo: 'site', urlCheck: { status: 'ok', urlPattern: `${SITE}/{slug}.html`, folder: 'pseo-pages', pagesNowLive: 1 }, urlPattern: `${SITE}/{slug}.html` } }]);
  assert.deepEqual(updates, [{ id: 'red', fields: { expected_url: `${SITE}/how-to-x.html` } }]);
  assert.deepEqual(rechecked, [`${SITE}/how-to-x.html`]);
  assert.equal(result.pagesNowLive, 1);
});

test('not serving: the old pattern is removed from the connection; nothing is re-checked', async () => {
  const saved = [];
  const target = { ...TARGET(), config: { ...TARGET().config, urlPattern: 'https://old/{slug}' } };
  await runUrlCheck({
    target,
    project: PROJECT,
    deps: { check: async () => ({ status: 'not-serving', message: NOT_SERVING_MESSAGE }), save: async (id, config) => saved.push(config), loadEntries: async () => assert.fail('no re-check') },
  });
  assert.equal('urlPattern' in saved[0], false);
  assert.equal(saved[0].urlCheck.status, 'not-serving');
});

test('recheckPagesWithPattern only touches this connection\'s red pages', async () => {
  const target = TARGET('content/pages');
  const entries = [
    { id: 'mine', generation_status: 'committed', page_path: '/content/pages/a.html' },
    { id: 'stamped-mine', generation_status: 'committed', publish_target_id: 't1', page_path: '/elsewhere/b.html' },
    { id: 'not-mine', generation_status: 'committed', page_path: '/pseo-pages/c.html' },
  ];
  const urls = [];
  await recheckPagesWithPattern({ entries, target, pattern: `${SITE}/guides/{slug}`, update: async () => {}, recheck: async (e) => (urls.push(e.expected_url), { live: false }) });
  assert.deepEqual(urls, [`${SITE}/guides/a`, `${SITE}/guides/b`]);
});

// ---- the saved pattern is used everywhere ----

test('publishing uses the saved pattern for the page URL, canonical tag and manifest path', () => {
  const content = { meta: { title: 'How To X' }, sections: [{ heading: 'H', bodyHtml: '<p>x</p>' }], faq: [] };
  const withPattern = renderStaticPageFile({ project: PROJECT, entry: { keyword: 'how to x' }, content, siteProfile: null, output: DEFAULT_STATIC_OUTPUT, urlPattern: `${SITE}/{slug}.html` });
  assert.equal(withPattern.url, `${SITE}/how-to-x.html`);
  assert.equal(withPattern.publicPath, '/how-to-x.html');
  assert.equal(withPattern.filePath, 'pseo-pages/how-to-x.html', 'the repo path is unchanged');
  assert.match(withPattern.html, /<link rel="canonical" href="https:\/\/motmultiply\.com\/how-to-x\.html" \/>/);
  const without = renderStaticPageFile({ project: PROJECT, entry: { keyword: 'how to x' }, content, siteProfile: null, output: resolvePseoOutputFolder({ pseoOutputFolder: 'Motm-x' }) });
  assert.equal(without.url, `${SITE}/how-to-x`, 'unchecked connection: the old guess, as before');
});

test('the live re-check and the connection choice recognise the saved pattern', () => {
  const target = { ...TARGET('Motm-x'), config: { ...TARGET('Motm-x').config, urlPattern: `${SITE}/{slug}.html` } };
  assert.equal(deriveStaticPageUrl({ sourceUrl: SITE, target, entry: { keyword: 'how to x' } }), `${SITE}/how-to-x.html`);
  assert.equal(publishedTargetFor({ expected_url: `${SITE}/how-to-x.html` }, [target]), target);
});

test('a not-serving connection: committed pages say so at once (no rebuild, no 8-minute wait)', async () => {
  const target = { id: 't1', method: 'github', config: { owner: 'o', repo: 'r', urlCheck: { status: 'not-serving', folder: 'Motm-x', suggestions: [{ folder: 'insights', pattern: 'p' }] } } };
  const fields = notServingFields(target, `${SITE}/a`, new Date('2026-11-27T00:00:00Z'));
  assert.deepEqual(fields, {
    generation_status: 'committed',
    generation_error: 'Not deployed: Site is not serving this folder — ask a developer (Motm-x/ in o/r is not served by the site; folders it does serve: insights/)',
    expected_url: `${SITE}/a`,
    publish_attempted_at: '2026-11-27T00:00:00.000Z',
  });
  const updates = [];
  let rebuilds = 0;
  let checks = 0;
  await republishStaticPagesToGithub({
    project: PROJECT,
    sourceTarget: target,
    pages: [{ id: 'e1', keyword: 'a', generated_content: { sections: [] } }],
    siteProfile: null,
    deps: {
      resolveContactDestination: async () => ({ verified: false }),
      publishStaticBatchToGithub: async () => [{ entryId: 'e1', ok: true, filePath: '/Motm-x/a.html', url: `${SITE}/a` }],
      resolveSourceDeployPath: async () => assert.fail('no rebuild'),
      publishPlan: () => ({ afterCommit: async () => rebuilds++ }),
      verifyPageLive: async () => (checks++, { live: false }),
      updateEntryFields: async (id, f) => (updates.push(f), { error: null }),
    },
  });
  assert.equal(rebuilds + checks, 0);
  assert.match(updates[0].generation_error, /^Not deployed: Site is not serving this folder — ask a developer/);
  assert.equal(updates[0].publish_target_id, 't1');
});

test('probe page: if deleting it fails, the check still succeeds and reports the file left in the repo', async () => {
  const { listFolder, readFile } = repo({});
  let probe;
  const fetchImpl = async (url) => (probe && new URL(url).pathname === `/pseo-pages/${probe.slug}.html` ? { ok: true, status: 200, text: async () => probe.html } : { ok: false, status: 404, text: async () => '' });
  const r = await checkTargetUrls({
    target: TARGET(),
    project: PROJECT,
    deps: {
      headers: {},
      listFolder,
      readFile,
      fetchImpl,
      sleep: async () => {},
      commit: async (ctx, files) => {
        if (files[0].delete) throw new Error('HTTP 403');
        probe = { slug: files[0].path.split('/').pop().replace('.html', ''), html: files[0].content };
      },
    },
  });
  assert.equal(r.status, 'ok');
  assert.match(r.probeLeftInRepo, /^pseo-pages\/pseo-url-check-[0-9a-f]{12}\.html$/);
});

test('on a publish (allowProbe false) an empty folder is never probed and nothing is saved', async () => {
  const { listFolder, readFile } = repo({});
  const r = await checkTargetUrls({ target: TARGET(), project: PROJECT, allowProbe: false, deps: { headers: {}, listFolder, readFile, commit: async () => assert.fail('no probe on publish') } });
  assert.equal(r.status, 'unchecked');
  const saved = [];
  const run = await runUrlCheck({ target: TARGET(), project: PROJECT, allowProbe: false, deps: { check: async (args) => (assert.equal(args.allowProbe, false), r), save: async (...a) => saved.push(a) } });
  assert.equal(run.config, null);
  assert.equal(saved.length, 0, 'checked again once the folder has pages');
});

test('check all connections: one at a time, projects with an active run skipped, each result summarised', async () => {
  const order = [];
  const items = [
    { project: { id: 'p1', source_url: 'https://a.example' }, target: { id: 't1' } },
    { project: { id: 'p2', source_url: 'https://b.example' }, target: { id: 't2' } },
    { project: { id: 'p3', source_url: 'https://c.example' }, target: { id: 't3' } },
    { project: { id: 'p4', source_url: 'https://d.example' }, target: { id: 't4' } },
  ];
  const results = {
    t1: { status: 'ok', urlPattern: 'https://a.example/{slug}.html', pagesNowLive: 3 },
    t3: { status: 'not-serving', message: NOT_SERVING_MESSAGE, folder: 'Motm-x', suggestions: [{ folder: 'insights' }] },
    t4: { status: 'error', message: 'URL check failed: HTTP 401' },
  };
  const report = await checkAllConnections({
    items,
    deps: { isRunActive: (id) => id === 'p2', run: async ({ target }) => (order.push(target.id), results[target.id]) },
  });
  assert.deepEqual(order, ['t1', 't3', 't4']);
  assert.deepEqual(report.map((r) => [r.projectId, r.status, r.detail]), [
    ['p1', 'done', 'pages served at https://a.example/{slug}.html; 3 page(s) now live'],
    ['p2', 'skipped', 'a generation run is active'],
    ['p3', 'done', 'Site is not serving this folder — ask a developer (Motm-x/); folders it serves: insights/'],
    ['p4', 'failed', 'URL check failed: HTTP 401'],
  ]);
});

test('first publish: a GitHub connection with no saved URL check is checked first (existing pages only, no probe); a checked one is not', async () => {
  const github = { id: 'gh', method: 'github', config: { owner: 'o', repo: 'r' }, encrypted_credentials: 'enc' };
  const calls = [];
  const run = async (args) => (calls.push(args), { status: 'ok', urlPattern: `${SITE}/{slug}.html`, config: { ...args.target.config, urlPattern: `${SITE}/{slug}.html`, urlCheck: { status: 'ok' } } });
  const publish = (target) =>
    publishViaConnectedTargets({ project: PROJECT, entry: { id: 'e1' }, content: { sections: [] }, blueprint: null, siteProfile: { siteShell: { hash: 'h' } }, logTag: '[t]', deps: { getVerifiedPublishTargets: async () => [target], runUrlCheck: run, resolveSourceDeployPath: async () => { throw new Error('stop here'); } } }).catch((err) => assert.equal(err.message, 'stop here'));
  await publish(github);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].allowProbe, false);
  assert.equal(calls[0].target, github);
  await publish({ ...github, config: { ...github.config, urlCheck: { status: 'ok' } } });
  assert.equal(calls.length, 1, 'already checked: not checked again on every publish');
});

// ---- Next.js sites (exportgtm, indigtm): pages are routes, not files in a folder ----

const NEXT_SITE = 'https://exportgtm.com';
const routeCode = (title) => `// Generated by PSEO Agent\nexport const metadata = {\n  "title": ${JSON.stringify(title)},\n  "description": "d"\n};\nexport default function P() { return (<main><h1>{${JSON.stringify(title)}}</h1></main>); }\n`;
function nextRepo(routes, extra = {}) {
  const files = { 'next.config.ts': '', 'src/app/layout.tsx': '', 'src/app/page.tsx': '', 'pseo-pages/old-fallback.html': page('Old Fallback'), ...extra };
  for (const [slug, title] of Object.entries(routes)) files[`src/app/pseo/${slug}/page.tsx`] = routeCode(title);
  const { listFolder, readFile } = repo(files);
  return { listFolder, readFile, listTree: async () => Object.keys(files) };
}
const nextProject = { id: 'p-export', source_url: `${NEXT_SITE}/` };

test('Next.js site: the route URL (/pseo/{slug}) is confirmed against live route pages; stale pseo-pages/ files are ignored', async () => {
  const deps = nextRepo({ 'how-to-create-an-export-ready-company-profile': 'How to Create an Export-Ready Company Profile?' });
  const web = site({ '/pseo/how-to-create-an-export-ready-company-profile': page('How to Create an Export-Ready Company Profile? | ExportGTM') });
  const r = await checkTargetUrls({ target: TARGET(), project: nextProject, deps: { headers: {}, ...deps, fetchImpl: web.impl, commit: async () => assert.fail('never a probe on a Next.js site') } });
  assert.equal(r.status, 'ok');
  assert.equal(r.kind, 'nextjs-route');
  assert.equal(r.urlPattern, `${NEXT_SITE}/pseo/{slug}`);
  assert.deepEqual(web.calls, ['/pseo/how-to-create-an-export-ready-company-profile'], 'pseo-pages/ was never tested');
});

test('Next.js site: a route that does not answer yet (slow rebuild) or no routes yet -> "unchecked", NEVER "not serving"', async () => {
  const slow = await checkTargetUrls({ target: TARGET(), project: nextProject, deps: { headers: {}, ...nextRepo({ 'new-page': 'New Page' }), fetchImpl: site({}).impl } });
  assert.equal(slow.status, 'unchecked');
  assert.match(slow.message, /rebuild may still be running/);
  const empty = await checkTargetUrls({ target: TARGET(), project: nextProject, deps: { headers: {}, ...nextRepo({}), fetchImpl: site({}).impl } });
  assert.equal(empty.status, 'unchecked');
  const saved = [];
  await runUrlCheck({ target: TARGET(), project: nextProject, deps: { check: async () => slow, save: async (...a) => saved.push(a) } });
  assert.equal(saved.length, 0, 'an unchecked result is not saved');
});

test('an explicit output folder on a Next.js repo is still checked as a static folder', async () => {
  const deps = nextRepo({}, { 'public/guides/a.html': page('Guide A') });
  const r = await checkTargetUrls({ target: TARGET('public/guides'), project: nextProject, deps: { headers: {}, ...deps, fetchImpl: site({ '/guides/a.html': page('Guide A') }).impl } });
  assert.equal(r.kind, undefined);
  assert.equal(r.urlPattern, `${NEXT_SITE}/guides/{slug}.html`);
});

test('route title parser: metadata title (JSON-escaped), else the H1', () => {
  assert.equal(nextRouteMarker(routeCode('Say "hi" \\ there')), 'Say "hi" \\ there');
  assert.equal(nextRouteMarker('<h1>{"Only H1"}</h1>'), 'Only H1');
  assert.equal(nextRouteMarker('no title'), null);
});

test('"not serving" only short-cuts a static file in the unserved folder; a Next.js route always gets its rebuild + live check', () => {
  const check = { status: 'not-serving', folder: 'pseo-pages' };
  assert.equal(isUnservedStaticFile(check, '/pseo-pages/a.html'), true);
  assert.equal(isUnservedStaticFile(check, 'src/app/pseo/a/page.tsx'), false, 'exportgtm/indigtm pages');
  assert.equal(isUnservedStaticFile(check, '/insights/a.html'), false, 'another folder');
  assert.equal(isUnservedStaticFile(check, '/pseo-pages/sub/a.html'), false);
  assert.equal(isUnservedStaticFile({ status: 'ok', folder: 'pseo-pages' }, '/pseo-pages/a.html'), false);
  assert.equal(isUnservedStaticFile(undefined, '/pseo-pages/a.html'), false);
});

test('slugs from saved paths: static file, App Router route, Pages Router route', () => {
  assert.equal(slugFromPagePath('/pseo-pages/how-to-x.html'), 'how-to-x');
  assert.equal(slugFromPagePath('src/app/pseo/how-to-x/page.tsx'), 'how-to-x');
  assert.equal(slugFromPagePath('pages/pseo/how-to-x.tsx'), 'how-to-x');
  assert.equal(slugFromPagePath(null), '');
});

test('re-checking red Next.js pages uses the route slug (not "page.tsx")', async () => {
  const target = { id: 't1', method: 'github', config: { owner: 'o', repo: 'r', urlPattern: `${NEXT_SITE}/pseo/{slug}`, urlCheck: { status: 'ok', kind: 'nextjs-route', folder: 'src/app/pseo' } } };
  const urls = [];
  await recheckPagesWithPattern({
    entries: [
      { id: 'a', generation_status: 'verification_failed', page_path: 'src/app/pseo/how-to-x/page.tsx' },
      { id: 'b', generation_status: 'committed', publish_target_id: 't1', page_path: 'src/app/pseo/how-to-y/page.tsx' },
      { id: 'c', generation_status: 'committed', page_path: '/pseo-pages/stale.html' },
    ],
    target,
    pattern: target.config.urlPattern,
    update: async () => {},
    recheck: async (e) => (urls.push(e.expected_url), { live: true }),
  });
  assert.deepEqual(urls, [`${NEXT_SITE}/pseo/how-to-x`, `${NEXT_SITE}/pseo/how-to-y`]);
});

test('a Next.js route pattern is never applied to static page files', async () => {
  const target = { id: 't1', method: 'github', config: { owner: 'o', repo: 'r', urlPattern: `${NEXT_SITE}/pseo/{slug}`, urlCheck: { status: 'ok', kind: 'nextjs-route' } }, encrypted_credentials: encryptCredential('tok') };
  const results = await withNoNetwork(() =>
    publishStaticBatchToGithub({ target, project: nextProject, items: [{ entry: { id: 'e1', keyword: 'how to x' }, content: { meta: { title: 'X' }, sections: [], faq: [] } }], siteProfile: null, deps: { commitFilesToRepo: async () => 'sha1' } })
  );
  assert.equal(results[0].url, null, 'the static-file default, not /pseo/{slug}');
});

async function withNoNetwork(fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

test('switchToServedFolder: folder not served but pseo-pages/ is -> publish there (preferred over others)', async () => {
  const { switchToServedFolder } = await import('./urlProbe.js');
  const result = {
    status: 'not-serving',
    folder: 'Motm-technologies-landing-page-for-ads',
    suggestions: [
      { folder: 'case-studies', pattern: 'https://motmultiply.com/case-studies/{slug}' },
      { folder: 'pseo-pages', pattern: 'https://motmultiply.com/pseo-pages/{slug}.html' },
    ],
  };
  const out = switchToServedFolder(result, { owner: 'o', repo: 'Motm-technologies-landing-page-for-ads', pseoOutputFolder: 'Motm-technologies-landing-page-for-ads' });
  assert.equal(out.pseoOutputFolder, 'pseo-pages');
  assert.equal(out.urlPattern, 'https://motmultiply.com/pseo-pages/{slug}.html');
  assert.equal(out.urlCheck.status, 'ok');
  assert.equal(out.urlCheck.switchedFrom, 'Motm-technologies-landing-page-for-ads');
});

test('switchToServedFolder: no served folder at all (e.g. the site is not deployed from this repo) -> no change', async () => {
  const { switchToServedFolder } = await import('./urlProbe.js');
  assert.equal(switchToServedFolder({ status: 'not-serving', folder: 'x', suggestions: [] }, {}), null);
  assert.equal(switchToServedFolder({ status: 'ok', folder: 'x', urlPattern: 'u' }, {}), null);
  const first = switchToServedFolder({ status: 'not-serving', folder: 'x', suggestions: [{ folder: 'insights', pattern: 'https://s/insights/{slug}' }] }, {});
  assert.equal(first.pseoOutputFolder, 'insights', 'no pseo-pages/: the first served folder');
});

test('runUrlCheck: a brand-new connection whose folder is not served is saved pointing at a served folder', async () => {
  const { runUrlCheck } = await import('./urlProbe.js');
  let saved;
  const out = await runUrlCheck({
    target: { id: `t-${Date.now()}`, method: 'github', config: { owner: 'o', repo: 'newsite', pseoOutputFolder: 'newsite' } },
    project: { id: 'p', source_url: 'https://newsite.example' },
    deps: {
      check: async () => ({ status: 'not-serving', folder: 'newsite', suggestions: [{ folder: 'pseo-pages', pattern: 'https://newsite.example/pseo-pages/{slug}.html' }] }),
      save: async (_id, config) => (saved = config),
      loadEntries: async () => [],
      update: async () => {},
      recheck: async () => ({ live: false }),
    },
  });
  assert.equal(saved.pseoOutputFolder, 'pseo-pages');
  assert.equal(saved.urlPattern, 'https://newsite.example/pseo-pages/{slug}.html');
  assert.equal(out.urlPattern, 'https://newsite.example/pseo-pages/{slug}.html');
});

// SCRUM-159/160: a website address nobody can reach (e.g. ".agency" left off)
// is reported as that, never as "Site is not serving this folder".
test('site address unreachable: status "unreachable", not "not serving", and the folder is left alone', async () => {
  const { listFolder, readFile } = repo({ 'pseo-pages/a.html': page('Page A') });
  const fetchImpl = async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  };
  const project = { ...PROJECT, source_url: 'https://testify-solutions.forgegrowth' };
  const r = await checkTargetUrls({
    target: TARGET(),
    project,
    deps: { headers: {}, listFolder, readFile, fetchImpl, checkReachable: async () => ({ ok: false, reason: 'not-found', error: "We couldn't find a website at testify-solutions.forgegrowth." }) },
  });
  assert.equal(r.status, 'unreachable');
  assert.equal(r.site, 'https://testify-solutions.forgegrowth');
  assert.match(r.detail, /couldn't find a website/);
  assert.equal(isUnservedStaticFile(r, 'pseo-pages/x.html'), false);
});

test('every URL fails on the network but the site answers: still judged as a folder problem', async () => {
  const { listFolder, readFile } = repo({ 'pseo-pages/a.html': page('Page A') });
  const fetchImpl = async () => {
    throw new TypeError('fetch failed');
  };
  const r = await checkTargetUrls({ target: TARGET(), project: PROJECT, deps: { headers: {}, listFolder, readFile, fetchImpl, checkReachable: async () => ({ ok: true }) } });
  assert.equal(r.status, 'not-serving');
  assert.equal(r.site, SITE);
});

test('not-serving page message names the site that was checked', () => {
  const f = notServingFields({ config: { owner: 'o', repo: 'client-x', urlCheck: { folder: 'pseo-pages', site: 'https://growthstack.biz' } } }, null);
  assert.match(f.generation_error, /not served by the site at https:\/\/growthstack\.biz/);
  assert.match(f.generation_error, /website address is wrong/);
});
