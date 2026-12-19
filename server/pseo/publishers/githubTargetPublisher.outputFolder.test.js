import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptCredential } from '../../lib/credentialsCrypto.js';
import {
  validatePseoOutputFolder,
  resolvePseoOutputFolder,
  publishToGithubTarget,
  removePageFromGithubTarget,
  verifyGithubTarget,
  DEFAULT_STATIC_OUTPUT,
} from './githubTargetPublisher.js';
import { resolveExpectedLiveUrl } from '../publishEntry.js';
import { deriveExpectedLiveUrl } from '../liveCheck.js';
import { staticArtifactForPagePath } from '../publishPage.js';

const SITE = 'https://site.example';
const SLUG = 'export-market-selection-for-indian-manufacturers';
const ENTRY = { id: 'entry-1', keyword: 'export market selection for indian manufacturers' };
const CONTENT = {
  meta: { title: 'Export Market Selection', description: 'A guide.' },
  sections: [{ heading: 'Overview', level: 'h2', bodyHtml: '<p>Body.</p>' }],
  faq: [],
  cta: null,
};

function target(config) {
  return { id: 't1', method: 'github', config, encrypted_credentials: encryptCredential('tok') };
}

// In-memory GitHub: `files` is the repo at the branch head; every commit's
// tree entries (with decoded blob content) are recorded on `commits`. The
// tree includes a Vite app + blog listing so smart routing WOULD be possible,
// proving explicit mode never uses it.
function fakeGithub({ branch = 'main', files = {} } = {}) {
  const requests = [];
  const blobs = new Map();
  const commits = [];
  const treePaths = ['artifacts/site/vite.config.ts', 'artifacts/site/src/App.tsx', 'artifacts/site/src/pages/Insights.tsx', 'next.config.js', ...Object.keys(files)];
  let blobCount = 0;
  const impl = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    requests.push({ method, url: u, body });
    if (!u.startsWith('https://api.github.com/')) return { ok: false, status: 404, json: async () => ({}), text: async () => '', headers: new Map() };

    if (/\/git\/trees\/[^/?]+\?recursive=1$/.test(u)) {
      return { ok: true, json: async () => ({ tree: treePaths.map((p) => ({ path: p })) }) };
    }
    if (method === 'GET' && u.includes('/contents/')) {
      const p = decodeURIComponent(u.match(/\/contents\/([^?]+)/)[1]);
      if (!(p in files)) return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
      return { ok: true, json: async () => ({ type: 'file', content: Buffer.from(files[p], 'utf8').toString('base64') }) };
    }
    if (method === 'GET' && u.endsWith(`/git/ref/heads/${branch}`)) return { ok: true, json: async () => ({ object: { sha: 'head-sha' } }) };
    if (method === 'GET' && u.endsWith('/git/commits/head-sha')) return { ok: true, json: async () => ({ tree: { sha: 'base-tree' } }) };
    if (method === 'POST' && u.endsWith('/git/blobs')) {
      const sha = `blob-${++blobCount}`;
      blobs.set(sha, body.content);
      return { ok: true, json: async () => ({ sha }) };
    }
    if (method === 'POST' && u.endsWith('/git/trees')) {
      commits.push(body.tree.map((e) => ({ path: e.path, deleted: e.sha === null, content: e.sha ? blobs.get(e.sha) : null })));
      return { ok: true, json: async () => ({ sha: 'new-tree' }) };
    }
    if (method === 'POST' && u.endsWith('/git/commits')) return { ok: true, json: async () => ({ sha: 'new-commit-sha' }) };
    if (method === 'PATCH' && u.endsWith(`/git/refs/heads/${branch}`)) return { ok: true, json: async () => ({}) };
    if (method === 'GET' && u.endsWith('/commits/new-commit-sha')) return { ok: true, json: async () => ({ sha: 'new-commit-sha' }) };
    throw new Error(`unmocked GitHub request: ${method} ${u}`);
  };
  return { impl, requests, commits };
}

// ---- validator ----

test('validatePseoOutputFolder: accepts and normalizes repository-relative folders', () => {
  const cases = {
    'pseo-pages': 'pseo-pages',
    'content/pseo-pages': 'content/pseo-pages',
    'public/pseo-pages': 'public/pseo-pages',
    './pseo-pages': 'pseo-pages',
    'pseo-pages/': 'pseo-pages',
    '  content//pseo-pages/ ': 'content/pseo-pages',
    'content\\pseo-pages': 'content/pseo-pages',
    'blog/generated_pages.v2': 'blog/generated_pages.v2',
  };
  for (const [raw, expected] of Object.entries(cases)) {
    assert.deepEqual(validatePseoOutputFolder(raw), { ok: true, value: expected }, raw);
  }
});

test('validatePseoOutputFolder: empty/unset means no folder', () => {
  for (const raw of [undefined, null, '', '   ', './', '.']) {
    assert.deepEqual(validatePseoOutputFolder(raw), { ok: true, value: null }, String(raw));
  }
});

test('validatePseoOutputFolder: rejects unsafe or invalid paths', () => {
  const bad = [
    '../pseo-pages',
    'foo/../../bar',
    'a/./b',
    '..',
    '/etc/pseo',
    '/pseo-pages',
    'C:\\pseo',
    'c:/pseo',
    '\\\\server\\share',
    '//server/share',
    '.git',
    '.git/hooks',
    '.github',
    '.github/workflows',
    'pages/.gitignore-dir',
    'bad\u0000name',
    'tab\tname',
    'has space',
    'a:b',
    'star*',
    'ends.',
    'refs.lock',
    'a'.repeat(201),
    Array(11).fill('d').join('/'),
    42,
  ];
  for (const raw of bad) {
    const r = validatePseoOutputFolder(raw);
    assert.equal(r.ok, false, `expected rejection for ${JSON.stringify(raw)}`);
    assert.ok(r.error);
  }
});

// ---- resolver ----

test('resolvePseoOutputFolder: null when unset, normalized paths when set', () => {
  assert.equal(resolvePseoOutputFolder({}), null);
  assert.equal(resolvePseoOutputFolder({ pseoOutputFolder: '  ' }), null);
  assert.equal(resolvePseoOutputFolder(undefined), null);

  const out = resolvePseoOutputFolder({ pseoOutputFolder: './content//pseo-pages/' });
  assert.equal(out.repoDir, 'content/pseo-pages');
  assert.equal(out.manifestPath, 'content/pseo-pages/index.json');
  assert.equal(out.fileFor('foo'), 'content/pseo-pages/foo.html');
  assert.equal(out.publicPathFor('foo'), '/foo');
});

test('resolvePseoOutputFolder: the folder is repository storage only — the public path is always /<slug>, extensionless', () => {
  for (const folder of ['pseo-pages', 'content/pseo-pages', 'public/pseo-pages', 'artifacts/site/public/pseo-pages']) {
    const out = resolvePseoOutputFolder({ pseoOutputFolder: folder });
    assert.equal(out.fileFor('example-slug'), `${folder}/example-slug.html`, folder);
    assert.equal(out.publicPathFor('example-slug'), '/example-slug', folder);
  }
});

test('resolvePseoOutputFolder: an invalid stored folder throws instead of falling back to automatic routing', () => {
  assert.throws(() => resolvePseoOutputFolder({ pseoOutputFolder: '../escape' }), /invalid pseoOutputFolder/);
});

// SCRUM-146: GitHub credentials are checked first, so a bad token is never
// reported as a folder problem; the folder is only checked once GitHub says OK.
function repoResponse(status, body = {}) {
  return async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('verifyGithubTarget: an invalid token reports a GitHub error even when the folder is invalid', async (t) => {
  t.mock.method(globalThis, 'fetch', repoResponse(401, { message: 'Bad credentials' }));
  const r = await verifyGithubTarget({ owner: 'o', repo: 'r', token: 'bad', pseoOutputFolder: 'govinda@motm.tech' });
  assert.equal(r.ok, false);
  assert.match(r.error, /GitHub rejected this token/);
  assert.doesNotMatch(r.error, /output folder/i);
});

test('verifyGithubTarget: valid credentials + invalid folder still reports the folder', async (t) => {
  t.mock.method(globalThis, 'fetch', repoResponse(200, { permissions: { push: true }, default_branch: 'main', full_name: 'o/r' }));
  const r = await verifyGithubTarget({ owner: 'o', repo: 'r', token: 't', pseoOutputFolder: '../x' });
  assert.equal(r.ok, false);
  assert.match(r.error, /PSEO output folder/);
});

test('validatePseoOutputFolder: an autofilled email gets a plain explanation', () => {
  const r = validatePseoOutputFolder('govinda@motm.tech');
  assert.equal(r.ok, false);
  assert.match(r.error, /looks like an email address/);
});

// ---- explicit-folder publish ----

test('explicit folder: commits <folder>/<slug>.html + <folder>/index.json only, with an extensionless public URL', async (t) => {
  const gh = fakeGithub();
  t.mock.method(globalThis, 'fetch', gh.impl);

  const result = await publishToGithubTarget({
    target: target({ owner: 'motm-websites', repo: 'client-site', branch: 'main', pseoOutputFolder: 'pseo-pages' }),
    project: { company_name: 'Acme', source_url: `${SITE}/some/page` },
    entry: ENTRY,
    content: CONTENT,
    blueprint: null,
    siteProfile: undefined,
  });

  assert.equal(gh.commits.length, 1);
  const written = gh.commits[0].map((f) => f.path).sort();
  assert.deepEqual(written, [`pseo-pages/${SLUG}.html`, 'pseo-pages/index.json']);

  // repository artifact keeps the folder and .html; the public URL has neither
  assert.equal(result.filePath, `/pseo-pages/${SLUG}.html`);
  assert.equal(result.publicPath, `/${SLUG}`);
  assert.equal(result.url, `${SITE}/${SLUG}`);
  assert.doesNotMatch(result.url, /\.html$|\/pseo-pages\//);

  // canonical tag is the extensionless root URL
  const html = gh.commits[0].find((f) => f.path.endsWith('.html')).content;
  assert.ok(html.includes(`<link rel="canonical" href="${SITE}/${SLUG}" />`));
  assert.ok(!html.includes(`${SLUG}.html`));
  assert.ok(!html.includes(`/pseo-pages/${SLUG}`));

  // manifest public path is the extensionless root path
  const manifest = JSON.parse(gh.commits[0].find((f) => f.path === 'pseo-pages/index.json').content);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].slug, SLUG);
  assert.equal(manifest[0].path, `/${SLUG}`);
});

test('explicit folder: a nested folder (content/pseo-pages) still yields the root public URL', async (t) => {
  const gh = fakeGithub();
  t.mock.method(globalThis, 'fetch', gh.impl);

  const result = await publishToGithubTarget({
    target: target({ owner: 'o', repo: 'r', branch: 'main', pseoOutputFolder: 'content/pseo-pages' }),
    project: { company_name: 'Acme', source_url: SITE },
    entry: ENTRY,
    content: CONTENT,
    blueprint: null,
  });

  assert.equal(result.filePath, `/content/pseo-pages/${SLUG}.html`);
  assert.equal(result.url, `${SITE}/${SLUG}`);
  assert.equal(resolveExpectedLiveUrl({ publishResult: result, targetMethod: 'github', sourceUrl: SITE }), `${SITE}/${SLUG}`);
});

test('explicit folder: never uses smart routing or the Next.js destination', async (t) => {
  const gh = fakeGithub();
  t.mock.method(globalThis, 'fetch', gh.impl);

  await publishToGithubTarget({
    target: target({ owner: 'o', repo: 'r', branch: 'main', pseoOutputFolder: 'content/pseo-pages' }),
    project: { company_name: 'Acme', source_url: SITE },
    entry: ENTRY,
    content: CONTENT,
    blueprint: null,
  });

  const contentReads = gh.requests.filter((r) => r.method === 'GET' && r.url.includes('/contents/')).map((r) => decodeURIComponent(r.url.match(/\/contents\/([^?]+)/)[1]));
  assert.ok(!contentReads.some((p) => /App\.tsx|Insights\.tsx|package\.json/.test(p)), `unexpected smart-routing reads: ${contentReads}`);
  const written = gh.commits.flat().map((f) => f.path);
  assert.deepEqual(written.sort(), [`content/pseo-pages/${SLUG}.html`, 'content/pseo-pages/index.json']);
  assert.ok(!written.some((p) => /^artifacts\/|src\/pages|App\.tsx|^app\/|\/page\.tsx$/.test(p)));
});

test('explicit folder: the configured branch is used for reads, the commit and the ref update', async (t) => {
  const gh = fakeGithub({ branch: 'release/pseo' });
  t.mock.method(globalThis, 'fetch', gh.impl);

  await publishToGithubTarget({
    target: target({ owner: 'o', repo: 'r', branch: 'release/pseo', pseoOutputFolder: 'pseo-pages' }),
    project: { company_name: 'Acme', source_url: SITE },
    entry: ENTRY,
    content: CONTENT,
    blueprint: null,
  });

  assert.ok(gh.requests.some((r) => r.method === 'PATCH' && r.url.endsWith('/git/refs/heads/release/pseo')));
  assert.ok(gh.requests.some((r) => r.method === 'GET' && r.url.endsWith('/git/ref/heads/release/pseo')));
  // The manifest is read at that branch's head commit — the exact version the commit is built on.
  assert.ok(gh.requests.some((r) => r.url.includes('/contents/pseo-pages/index.json?ref=head-sha')));
  assert.ok(!gh.requests.some((r) => r.url.includes('heads/pseo-pages')), 'folder must never be used as a branch');
});

test('explicit folder: re-publishing replaces the manifest entry instead of duplicating it', async (t) => {
  const existing = JSON.stringify([
    { slug: SLUG, path: `/pseo-pages/${SLUG}`, title: 'old' },
    { slug: 'other', path: '/pseo-pages/other', title: 'Other' },
  ]);
  const gh = fakeGithub({ files: { 'pseo-pages/index.json': existing } });
  t.mock.method(globalThis, 'fetch', gh.impl);

  await publishToGithubTarget({
    target: target({ owner: 'o', repo: 'r', branch: 'main', pseoOutputFolder: 'pseo-pages' }),
    project: { company_name: 'Acme', source_url: SITE },
    entry: ENTRY,
    content: CONTENT,
    blueprint: null,
  });

  const manifest = JSON.parse(gh.commits[0].find((f) => f.path === 'pseo-pages/index.json').content);
  assert.deepEqual(manifest.map((m) => m.slug), [SLUG, 'other']);
});

test('live verification receives https://motsb2b.com/example-slug, never the /pseo-pages/ or .html form', () => {
  for (const folder of ['pseo-pages', 'content/pseo-pages']) {
    const out = resolvePseoOutputFolder({ pseoOutputFolder: folder });
    const publishResult = {
      filePath: `/${out.fileFor('example-slug')}`,
      url: deriveExpectedLiveUrl('https://motsb2b.com', out.publicPathFor('example-slug')),
    };
    assert.equal(publishResult.filePath, `/${folder}/example-slug.html`);
    const expected = resolveExpectedLiveUrl({ publishResult, targetMethod: 'github', sourceUrl: 'https://motsb2b.com' });
    assert.equal(expected, 'https://motsb2b.com/example-slug', folder);
    assert.notEqual(expected, 'https://motsb2b.com/pseo-pages/example-slug');
  }
});

// ---- default behavior unchanged ----

test('default (no folder): static fallback output is unchanged — pseo-pages/<slug>.html with the .html path, no explicit url', async (t) => {
  const gh = fakeGithub();
  // A plain static repo: no vite.config / next.config, so smart routing and Next.js don't apply.
  const staticImpl = async (url, opts) => {
    if (/\/git\/trees\/[^/?]+\?recursive=1$/.test(String(url))) {
      return { ok: true, json: async () => ({ tree: [{ path: 'index.html' }] }) };
    }
    return gh.impl(url, opts);
  };
  t.mock.method(globalThis, 'fetch', staticImpl);

  const result = await publishToGithubTarget({
    target: target({ owner: 'o', repo: 'r', branch: 'main' }),
    project: { company_name: 'Acme', source_url: SITE },
    entry: ENTRY,
    content: CONTENT,
    blueprint: null,
  });

  assert.deepEqual(gh.commits[0].map((f) => f.path).sort(), [`pseo-pages/${SLUG}.html`, 'pseo-pages/index.json']);
  assert.equal(result.filePath, `/pseo-pages/${SLUG}.html`);
  assert.equal(result.url, undefined);
  const manifest = JSON.parse(gh.commits[0].find((f) => f.path === 'pseo-pages/index.json').content);
  assert.equal(manifest[0].path, `/pseo-pages/${SLUG}.html`);
  const html = gh.commits[0].find((f) => f.path.endsWith('.html')).content;
  assert.ok(html.includes(`<link rel="canonical" href="${SITE}/pseo-pages/${SLUG}.html" />`));
  assert.equal(DEFAULT_STATIC_OUTPUT.publicPathFor('x'), '/pseo-pages/x.html');
});

// ---- delete ----

function deleteFixtures() {
  return {
    [`pseo-pages/${SLUG}.html`]: '<html>page</html>',
    'pseo-pages/index.json': JSON.stringify([
      { slug: SLUG, path: `/pseo-pages/${SLUG}` },
      { slug: 'other', path: '/pseo-pages/other' },
    ]),
  };
}

function assertDeletedFooAndManifest(gh) {
  assert.equal(gh.commits.length, 1);
  const deleted = gh.commits[0].filter((f) => f.deleted).map((f) => f.path);
  assert.deepEqual(deleted, [`pseo-pages/${SLUG}.html`]);
  const manifestUpdate = gh.commits[0].find((f) => f.path === 'pseo-pages/index.json');
  assert.deepEqual(JSON.parse(manifestUpdate.content).map((m) => m.slug), ['other']);
  const touched = gh.requests.map((r) => r.url).join('\n');
  assert.ok(!touched.includes('pseo-pages/pseo-pages'), 'folder must not be prefixed twice');
  assert.ok(!touched.includes('.html.html'), '.html must not be appended twice');
}

test('delete: page_path recorded — deletes <folder>/<slug>.html and its manifest entry directly', async (t) => {
  const gh = fakeGithub({ files: deleteFixtures() });
  t.mock.method(globalThis, 'fetch', gh.impl);

  const result = await removePageFromGithubTarget({
    target: target({ owner: 'o', repo: 'r', branch: 'main', pseoOutputFolder: 'pseo-pages' }),
    entry: { ...ENTRY, page_path: `/pseo-pages/${SLUG}.html`, generation_status: 'live' },
  });

  assert.equal(result.attempted, true);
  assertDeletedFooAndManifest(gh);
});

test('delete: page_path null for a committed page — derives <folder>/<slug>.html from the target folder and slug', async (t) => {
  const gh = fakeGithub({ files: deleteFixtures() });
  t.mock.method(globalThis, 'fetch', gh.impl);

  const result = await removePageFromGithubTarget({
    target: target({ owner: 'o', repo: 'r', branch: 'main', pseoOutputFolder: 'pseo-pages' }),
    entry: { ...ENTRY, page_path: null, generation_status: 'verification_failed' },
  });

  assert.equal(result.attempted, true);
  assertDeletedFooAndManifest(gh);
});

test('delete: page_path null and never committed — still a no-op without any GitHub call', async (t) => {
  const gh = fakeGithub({ files: deleteFixtures() });
  const fetchMock = t.mock.method(globalThis, 'fetch', gh.impl);

  const result = await removePageFromGithubTarget({
    target: target({ owner: 'o', repo: 'r', branch: 'main', pseoOutputFolder: 'pseo-pages' }),
    entry: { ...ENTRY, page_path: null, generation_status: 'failed' },
  });

  assert.equal(result.attempted, false);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('delete: an old default-fallback page_path ("/pseo-pages/x.html") no longer resolves to pseo-pages/pseo-pages/x.html.html', () => {
  assert.deepEqual(staticArtifactForPagePath(`/pseo-pages/${SLUG}.html`), {
    filePath: `pseo-pages/${SLUG}.html`,
    manifestPath: 'pseo-pages/index.json',
    slug: SLUG,
  });
  assert.deepEqual(staticArtifactForPagePath('/content/pseo-pages/foo.html'), {
    filePath: 'content/pseo-pages/foo.html',
    manifestPath: 'content/pseo-pages/index.json',
    slug: 'foo',
  });
  // a route-style page_path keeps the existing stale-fallback lookup
  assert.deepEqual(staticArtifactForPagePath('/best-cnc-machining'), {
    filePath: 'pseo-pages/best-cnc-machining.html',
    manifestPath: 'pseo-pages/index.json',
    slug: 'best-cnc-machining',
  });
});
