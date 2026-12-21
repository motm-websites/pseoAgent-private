import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encryptCredential } from '../lib/credentialsCrypto.js';
import {
  normalizeAdapterResult,
  normalizeVerifyResult,
  validateAdapterShape,
  githubAdapter,
  vercelAdapter,
  vpsAdapter,
  wordpressAdapter,
  STANDARD_ADAPTERS,
} from './adapterContract.js';

// Same convention as publishers/deploymentAdapters.test.js's own
// fakeTarget() helper — a real target row always carries a real encrypted
// token; deployToVercelTarget()/deployToWordpressTarget() decrypt it
// unconditionally, so a fake `target` missing this field fails inside
// credentialsCrypto.js, not inside anything this phase added.
function fakeTarget(method, config = {}, secret = 'test-secret') {
  return { id: `target-${method}`, method, config, encrypted_credentials: encryptCredential(secret) };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- normalizeAdapterResult() / normalizeVerifyResult() — pure, no mocking ----
// These prove the contract's normalization is technology-agnostic: the SAME
// function handles both real shapes found in this codebase (and degrades
// safely for anything else), without knowing or caring which publisher
// produced the input.

test('normalizeAdapterResult: the vercel/vps/wordpress shape ({success, url, message}) normalizes correctly', () => {
  const result = normalizeAdapterResult({ success: true, provider: 'vercel', deploymentId: 'dpl_1', url: 'https://x.example/p', filePath: null, message: 'deployed' });
  assert.deepEqual(result, { ok: true, live: false, liveUrl: 'https://x.example/p', detail: 'deployed', raw: { success: true, provider: 'vercel', deploymentId: 'dpl_1', url: 'https://x.example/p', filePath: null, message: 'deployed' } });
});

test('normalizeAdapterResult: the github shape ({ok, live, liveUrl}) normalizes correctly and preserves its own live flag', () => {
  const raw = { ok: true, committed: true, live: false, liveUrl: null, commitSha: 'abc123', filePath: '/pseo-pages/x.html', repo: 'acme/site', message: 'committed' };
  const result = normalizeAdapterResult(raw);
  assert.equal(result.ok, true);
  assert.equal(result.live, false);
  assert.equal(result.liveUrl, null);
  assert.equal(result.detail, 'committed');
  assert.equal(result.raw, raw);
});

test('normalizeAdapterResult: a failed vercel/vps/wordpress-shaped result normalizes to ok:false', () => {
  const result = normalizeAdapterResult({ success: false, provider: 'wordpress', deploymentId: null, url: null, filePath: null, message: 'WordPress rejected this username/application password' });
  assert.equal(result.ok, false);
  assert.equal(result.detail, 'WordPress rejected this username/application password');
});

test('normalizeAdapterResult: null/undefined/non-object input degrades safely, never throws', () => {
  for (const bad of [null, undefined, 'a string', 42]) {
    const result = normalizeAdapterResult(bad);
    assert.equal(result.ok, false);
    assert.equal(result.live, false);
    assert.equal(result.liveUrl, null);
  }
});

test('normalizeAdapterResult: an unrecognized object shape (neither `success` nor `ok` boolean) degrades to ok:false, keeps the raw value', () => {
  const raw = { weird: 'shape' };
  const result = normalizeAdapterResult(raw);
  assert.equal(result.ok, false);
  assert.equal(result.raw, raw);
});

test('normalizeVerifyResult: the shared {ok, error} shape already used by all four real verify functions', () => {
  assert.deepEqual(normalizeVerifyResult({ ok: true, projectName: 'acme' }), { ok: true, detail: null, raw: { ok: true, projectName: 'acme' } });
  assert.deepEqual(normalizeVerifyResult({ ok: false, error: 'bad token' }), { ok: false, detail: 'bad token', raw: { ok: false, error: 'bad token' } });
});

test('normalizeVerifyResult: malformed input degrades safely', () => {
  const result = normalizeVerifyResult(null);
  assert.equal(result.ok, false);
});

// ---- validateAdapterShape() — proven generic with a SYNTHETIC, made-up adapter ----
// Deliberately not one of the four real ones: this proves the contract
// itself has no hidden dependency on any specific publisher's technology.

test('validateAdapterShape: a well-formed synthetic adapter for an invented technology passes', () => {
  const fakeShopifyAdapter = {
    method: 'shopify-invented-for-this-test',
    verifyAccess: async () => ({ ok: true }),
    publish: async () => ({ ok: true }),
  };
  assert.deepEqual(validateAdapterShape(fakeShopifyAdapter), { ok: true, errors: [] });
});

test('validateAdapterShape: cleanup is optional — a conforming adapter with none is still valid (matches the real Vercel adapter)', () => {
  const noCleanup = { method: 'x', verifyAccess: async () => {}, publish: async () => {} };
  assert.equal(validateAdapterShape(noCleanup).ok, true);
});

test('validateAdapterShape: cleanup, if present, must be a function', () => {
  const badCleanup = { method: 'x', verifyAccess: async () => {}, publish: async () => {}, cleanup: 'not-a-function' };
  const result = validateAdapterShape(badCleanup);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('cleanup')));
});

test('validateAdapterShape: missing method is rejected', () => {
  const result = validateAdapterShape({ verifyAccess: async () => {}, publish: async () => {} });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('method')));
});

test('validateAdapterShape: missing verifyAccess is rejected', () => {
  const result = validateAdapterShape({ method: 'x', publish: async () => {} });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('verifyAccess')));
});

test('validateAdapterShape: missing publish is rejected', () => {
  const result = validateAdapterShape({ method: 'x', verifyAccess: async () => {} });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('publish')));
});

test('validateAdapterShape: non-object input is rejected without throwing', () => {
  assert.equal(validateAdapterShape(null).ok, false);
  assert.equal(validateAdapterShape(undefined).ok, false);
  assert.equal(validateAdapterShape('nope').ok, false);
});

// ---- the four real wrapped adapters conform to the contract they implement ----

test('all four real wrapped adapters (githubAdapter, vercelAdapter, vpsAdapter, wordpressAdapter) satisfy validateAdapterShape()', () => {
  for (const adapter of [githubAdapter, vercelAdapter, vpsAdapter, wordpressAdapter]) {
    const result = validateAdapterShape(adapter);
    assert.deepEqual(result, { ok: true, errors: [] }, `${adapter.method} adapter failed shape validation: ${result.errors.join('; ')}`);
  }
});

test('vercelAdapter deliberately has no cleanup — matches its own documented "no separately-deletable artifact" design, not an oversight', () => {
  assert.equal(vercelAdapter.cleanup, undefined);
});

test('githubAdapter, vpsAdapter, wordpressAdapter each have a real cleanup function', () => {
  assert.equal(typeof githubAdapter.cleanup, 'function');
  assert.equal(typeof vpsAdapter.cleanup, 'function');
  assert.equal(typeof wordpressAdapter.cleanup, 'function');
});

test('STANDARD_ADAPTERS is keyed by method, matching publishTargets.js\'s own METHOD_ADAPTERS convention', () => {
  assert.deepEqual(Object.keys(STANDARD_ADAPTERS).sort(), ['github', 's3', 'vercel', 'vps', 'wordpress']);
  assert.equal(STANDARD_ADAPTERS.github, githubAdapter);
});

// ---- real wiring: verifyAccess() genuinely calls through to the real underlying function ----
// One fetch call each — matches every verify*Target()'s own single-request
// shape, confirmed by reading each of them directly.

test('githubAdapter.verifyAccess: real call succeeds and normalizes', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    status: 200,
    ok: true,
    json: async () => ({ permissions: { push: true }, default_branch: 'main', full_name: 'acme/site', private: false }),
  }));
  const result = await githubAdapter.verifyAccess({ config: { owner: 'acme', repo: 'site' }, token: 'tok' });
  assert.equal(result.ok, true);
  assert.equal(result.detail, null);
  assert.equal(result.raw.fullName, 'acme/site');
});

test('githubAdapter.verifyAccess: real call failure (401) normalizes to ok:false with a readable detail', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({ status: 401, ok: false }));
  const result = await githubAdapter.verifyAccess({ config: { owner: 'acme', repo: 'site' }, token: 'bad' });
  assert.equal(result.ok, false);
  assert.match(result.detail, /rejected this token/);
});

test('vercelAdapter.verifyAccess: real call succeeds and normalizes', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => ({ name: 'acme-site', framework: 'nextjs', link: { repo: 'acme/site' } }),
  }));
  const result = await vercelAdapter.verifyAccess({ config: { projectId: 'prj_1' }, token: 'tok' });
  assert.equal(result.ok, true);
  assert.equal(result.raw.projectName, 'acme-site');
});

test('vercelAdapter.verifyAccess: missing token is caught before any network call (no fetch mock installed)', async () => {
  const result = await vercelAdapter.verifyAccess({ config: { projectId: 'prj_1' }, token: undefined });
  assert.equal(result.ok, false);
  assert.match(result.detail, /token is required/);
});

test('wordpressAdapter.verifyAccess: real call succeeds and normalizes', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => ({ id: 7, slug: 'admin', roles: ['administrator'] }),
  }));
  const result = await wordpressAdapter.verifyAccess({ config: { siteUrl: 'https://acme.example/', username: 'admin' }, token: 'app-pw' });
  assert.equal(result.ok, true);
  assert.equal(result.raw.wpUserId, 7);
});

test('wordpressAdapter.verifyAccess: non-https site URL is rejected before any network call', async () => {
  const result = await wordpressAdapter.verifyAccess({ config: { siteUrl: 'http://acme.example/', username: 'admin' }, token: 'app-pw' });
  assert.equal(result.ok, false);
  assert.match(result.detail, /https/);
});

test('vpsAdapter.verifyAccess: webhook mode (no sshHost) real call succeeds and normalizes', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200 }));
  const result = await vpsAdapter.verifyAccess({ config: { webhookUrl: 'https://vps.example/deploy' }, token: 'secret' });
  assert.equal(result.ok, true);
});

// ---- publish(ctx) accepts a normalized WebsiteProfile without special-casing it ----

test('publish() accepts a `profile` field on every adapter\'s context without throwing (network failure still normalizes cleanly)', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('simulated network failure');
  });
  const fakeProfile = { technology: { value: 'react-vite', confidence: 'high' }, hosting: null, framework: 'react + vite', appDir: '', routingFile: 'src/App.tsx', existingPages: [], componentConventions: null, contentStructure: { detected: false }, chrome: {}, confidence: 'high', errors: [], warnings: [] };

  const vercelResult = await vercelAdapter.publish({ target: fakeTarget('vercel', { projectId: 'prj_1' }), entry: { keyword: 'x' }, profile: fakeProfile });
  assert.equal(vercelResult.ok, false);

  const wpResult = await wordpressAdapter.publish({
    target: fakeTarget('wordpress', { siteUrl: 'https://acme.example/', username: 'admin' }),
    entry: { keyword: 'x' },
    content: {},
    profile: fakeProfile,
  });
  assert.equal(wpResult.ok, false);
});

// ---- architectural boundary checks ----

test('adapterContract.js does not import the Phase 3 resolver — no adapter selection logic in this phase', () => {
  const source = fs.readFileSync(path.join(__dirname, 'adapterContract.js'), 'utf8');
  assert.ok(!/from ['"].*deploymentAdapterSelection\.js['"]/.test(source), 'Phase 2 must not import or invoke the Phase 3 resolver');
});

test('adapterContract.js has zero production callers — not wired into publishEntry.js/publishTargets.js/pseoRoutes.js/routes', () => {
  const pseoDir = __dirname;
  const filesToCheck = ['publishEntry.js', 'publishTargets.js', 'pseoRoutes.js', 'publishPage.js', 'autoRunner.js', 'scheduler.js'];
  for (const file of filesToCheck) {
    const fullPath = path.join(pseoDir, file);
    if (!fs.existsSync(fullPath)) continue;
    const source = fs.readFileSync(fullPath, 'utf8');
    assert.ok(!source.includes('adapterContract'), `${file} must not reference adapterContract.js in Phase 2 — introducing the interface must not change any production publishing path`);
  }
});
