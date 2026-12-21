import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptCredential } from '../../lib/credentialsCrypto.js';
import { verifyVercelTarget, deployToVercelTarget } from './vercelAdapter.js';
import { EventEmitter } from 'node:events';
import { verifyVpsTarget, deployToVpsTarget, computeSha256Fingerprint, resolveContainedRemoteFile, resolveVpsPublicUrl, hasUrlPlaceholder } from './vpsAdapter.js';
import { verifyWordpressTarget, deployToWordpressTarget, fetchWithAuth, checkRankMathInHtml } from './wordpressAdapter.js';
import { verifyTargetCredentials, publishViaTarget, SUPPORTED_METHODS } from '../publishTargets.js';

// ---- shared test helpers ----

function jsonRes(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, url: '' };
}

// A redirect (3xx) response shaped closely enough to a real fetch Response
// for fetchWithAuth()'s manual-redirect loop (wordpressAdapter.js): only
// `status` and `headers.get('location')` are ever read off it before the
// loop moves on to the next hop.
function redirectRes(status, location) {
  return {
    ok: false,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'location' ? location : null) },
    json: async () => ({}),
    url: '',
  };
}

function target(method, config, secret = 'test-secret-value') {
  return { id: `target-${method}`, method, config, encrypted_credentials: encryptCredential(secret) };
}

const SAMPLE_CONTENT = {
  meta: { title: 'Best CNC Machining Services', description: 'A guide.' },
  answerFirst: '<p>Lead paragraph.</p>',
  sections: [{ heading: 'Overview', level: 'h2', bodyHtml: '<p>Body.</p>' }],
  faq: [{ question: 'Q1', answerHtml: '<p>A1</p>' }],
  cta: { headline: 'Get a quote', bodyHtml: '<p>Contact us.</p>', primaryActionPath: '/contact' },
};

// ============================================================================
// Vercel adapter
// ============================================================================

test('vercel: verifyVercelTarget fails with missing credentials (no projectId, no token)', async () => {
  const result = await verifyVercelTarget({ config: {}, token: null });
  assert.equal(result.ok, false);
  assert.match(result.error, /project ID/i);
});

test('vercel: verifyVercelTarget fails with invalid credentials (401 from Vercel)', async () => {
  const fetchImpl = async () => jsonRes(401, {});
  const result = await verifyVercelTarget({ config: { projectId: 'prj_123' }, token: 'bad-token', fetchImpl });
  assert.equal(result.ok, false);
  assert.match(result.error, /rejected this token/i);
});

test('vercel: verifyVercelTarget succeeds against a reachable, authorized project', async () => {
  const fetchImpl = async () => jsonRes(200, { name: 'my-site', framework: 'nextjs', link: { repo: 'acme/site' } });
  const result = await verifyVercelTarget({ config: { projectId: 'prj_123' }, token: 'good-token', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.projectName, 'my-site');
});

test('vercel: deployToVercelTarget succeeds via a Deploy Hook + a READY poll result', async () => {
  const hookCalls = [];
  const fetchImpl = async (url) => {
    hookCalls.push(url);
    return jsonRes(200, {});
  };
  const pollImpl = async () => ({ ok: true, deploymentId: 'dpl_1', url: 'https://my-site.vercel.app' });

  const t = target('vercel', { projectId: 'prj_123', deployHookUrl: 'https://api.vercel.com/v1/hooks/abc' });
  const result = await deployToVercelTarget({ target: t, entry: { keyword: 'cnc machining guide' }, fetchImpl, pollImpl });

  assert.equal(result.success, true);
  assert.equal(result.provider, 'vercel');
  assert.equal(result.url, 'https://my-site.vercel.app');
  assert.deepEqual(hookCalls, ['https://api.vercel.com/v1/hooks/abc']);
});

test('vercel: deployToVercelTarget uses pageUrlTemplate to construct the specific page URL when configured', async () => {
  const pollImpl = async () => ({ ok: true, deploymentId: 'dpl_1', url: 'https://my-site.vercel.app' });
  const t = target('vercel', { projectId: 'prj_123', pageUrlTemplate: 'https://my-site.com/insights/{slug}' });
  const result = await deployToVercelTarget({ target: t, entry: { keyword: 'CNC Machining Guide' }, pollImpl });
  assert.equal(result.url, 'https://my-site.com/insights/cnc-machining-guide');
});

test('vercel: deployToVercelTarget fails cleanly when the deployment never becomes ready (deployment failure)', async () => {
  const pollImpl = async () => ({ ok: false, error: 'Timed out after 90s waiting for a Vercel deployment to become ready' });
  const t = target('vercel', { projectId: 'prj_123' });
  const result = await deployToVercelTarget({ target: t, entry: { keyword: 'x' }, pollImpl });
  assert.equal(result.success, false);
  assert.equal(result.url, null);
  assert.match(result.message, /timed out/i);
});

// ---- Vercel REAL deployment (config.gitCommit present — "Final Stage:
// Deployment Integration") ----

test('vercel: deployToVercelTarget with a git commit creates a deployment via POST /v13/deployments with the exact gitSource payload', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/v13/deployments?')) {
      return jsonRes(200, { id: 'dpl_new_1', readyState: 'QUEUED', url: 'my-site-abc123.vercel.app' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const pollByIdImpl = async ({ deploymentId }) => {
    assert.equal(deploymentId, 'dpl_new_1'); // polls the RETURNED id, never "latest"
    return { ok: true, url: 'https://my-site.vercel.app' };
  };

  const t = target('vercel', {
    projectId: 'prj_123',
    projectName: 'my-site',
    gitCommit: { owner: 'acme', repo: 'site', branch: 'main', sha: 'abc1234def' },
  });
  const result = await deployToVercelTarget({
    target: t,
    entry: { keyword: 'x' },
    fetchImpl,
    pollByIdImpl,
  });

  assert.equal(result.success, true);
  assert.equal(result.url, 'https://my-site.vercel.app');

  const createCall = calls.find((c) => c.url.includes('/v13/deployments?'));
  assert.ok(createCall, 'expected a POST to /v13/deployments');
  const body = JSON.parse(createCall.opts.body);
  assert.equal(body.project, 'prj_123');
  assert.equal(body.name, 'my-site');
  assert.equal(body.target, 'production');
  assert.deepEqual(body.gitSource, { type: 'github', org: 'acme', repo: 'site', ref: 'main', sha: 'abc1234def' });
});

test('vercel: deployToVercelTarget skips polling entirely when the create response is already READY', async () => {
  const fetchImpl = async () => jsonRes(200, { id: 'dpl_2', readyState: 'READY', url: 'my-site-xyz.vercel.app' });
  let pollCalled = false;
  const pollByIdImpl = async () => {
    pollCalled = true;
    return { ok: true, url: 'https://should-not-be-used.example' };
  };

  const t = target('vercel', {
    projectId: 'prj_123',
    gitCommit: { owner: 'acme', repo: 'site', branch: 'main', sha: 'deadbeef' },
  });
  const result = await deployToVercelTarget({ target: t, entry: { keyword: 'x' }, fetchImpl, pollByIdImpl });

  assert.equal(pollCalled, false);
  assert.equal(result.success, true);
  assert.equal(result.url, 'https://my-site-xyz.vercel.app');
});

test('vercel: deployToVercelTarget refuses to guess when the git commit is present but incomplete (sha given, repo missing)', async () => {
  const t = target('vercel', { projectId: 'prj_123', gitCommit: { owner: 'acme', sha: 'abc123' } }); // missing repo
  const result = await deployToVercelTarget({ target: t, entry: { keyword: 'x' }, fetchImpl: async () => jsonRes(500, {}) });
  assert.equal(result.success, false);
  assert.match(result.message, /incomplete git commit/i);
});

test('vercel: deployToVercelTarget with a git commit reports a clean failure when Vercel rejects the deployment request', async () => {
  const fetchImpl = async () => jsonRes(400, { error: { message: 'Invalid gitSource' } });
  const t = target('vercel', { projectId: 'prj_123', gitCommit: { owner: 'acme', repo: 'site', branch: 'main', sha: 'abc123' } });
  const result = await deployToVercelTarget({ target: t, entry: { keyword: 'x' }, fetchImpl });
  assert.equal(result.success, false);
  assert.match(result.message, /Invalid gitSource/);
});

test('vercel: falls back to the Deploy-Hook/poll-latest path when no gitCommit is present, even with a source target theoretically available elsewhere', async () => {
  // Confirms the ORIGINAL fallback behavior is fully preserved for a Vercel
  // target connected with no separate GitHub source.
  const hookCalls = [];
  const fetchImpl = async (url) => {
    hookCalls.push(url);
    return jsonRes(200, {});
  };
  const pollImpl = async () => ({ ok: true, deploymentId: 'dpl_latest', url: 'https://my-site.vercel.app' });
  const t = target('vercel', { projectId: 'prj_123', deployHookUrl: 'https://api.vercel.com/v1/hooks/abc' });
  const result = await deployToVercelTarget({ target: t, entry: { keyword: 'x' }, fetchImpl, pollImpl });
  assert.equal(result.success, true);
  assert.deepEqual(hookCalls, ['https://api.vercel.com/v1/hooks/abc']);
});

// ============================================================================
// VPS adapter
// ============================================================================

test('vps: verifyVpsTarget fails with missing credentials (no webhookUrl)', async () => {
  const result = await verifyVpsTarget({ config: {}, token: 'secret' });
  assert.equal(result.ok, false);
  assert.match(result.error, /webhook URL/i);
});

test('vps: verifyVpsTarget rejects a plain-http webhook (credentials must never travel unencrypted)', async () => {
  const result = await verifyVpsTarget({ config: { webhookUrl: 'http://my-vps.example/deploy' }, token: 'secret' });
  assert.equal(result.ok, false);
  assert.match(result.error, /https/i);
});

test('vps: verifyVpsTarget fails with invalid credentials (401 from the deploy endpoint)', async () => {
  const fetchImpl = async () => jsonRes(401, {});
  const result = await verifyVpsTarget({ config: { webhookUrl: 'https://my-vps.example/deploy' }, token: 'bad', fetchImpl });
  assert.equal(result.ok, false);
  assert.match(result.error, /rejected this token/i);
});

test('vps: verifyVpsTarget succeeds against a reachable endpoint', async () => {
  const fetchImpl = async () => jsonRes(200, {});
  const result = await verifyVpsTarget({ config: { webhookUrl: 'https://my-vps.example/deploy' }, token: 'good', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.host, 'my-vps.example');
});

test('vps: deployToVpsTarget succeeds when the webhook accepts the trigger (deployment success)', async () => {
  const fetchImpl = async () => jsonRes(200, { deploymentId: 'deploy-42' });
  const t = target('vps', { webhookUrl: 'https://my-vps.example/deploy', host: 'my-vps.example' });
  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'x' }, fetchImpl });
  assert.equal(result.success, true);
  assert.equal(result.provider, 'vps');
  assert.equal(result.deploymentId, 'deploy-42');
});

test('vps: deployToVpsTarget fails cleanly when the webhook rejects the trigger (deployment failure)', async () => {
  const fetchImpl = async () => jsonRes(500, {});
  const t = target('vps', { webhookUrl: 'https://my-vps.example/deploy' });
  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'x' }, fetchImpl });
  assert.equal(result.success, false);
  assert.match(result.message, /HTTP 500/);
});

// ---- VPS SFTP mode (config.sshHost present — "Final Stage: Deployment
// Integration," the approved SFTP-only, no-remote-exec decision) ----

const FAKE_HOST_KEY = Buffer.from('fake-ed25519-host-key-bytes');
const CORRECT_FINGERPRINT = computeSha256Fingerprint(FAKE_HOST_KEY);

// A minimal fake ssh2 Client — an EventEmitter exposing exactly the surface
// vpsAdapter.js's connectSsh()/getSftp() actually use (.connect/.sftp/.end),
// injected via `sshClientFactory` (same injection convention as this
// codebase's other adapters' fetchImpl/dnsImpl/pollImpl). `connect()` calls
// the REAL hostVerifier function it's given — exercising vpsAdapter.js's own
// makeHostVerifier()/computeSha256Fingerprint() wiring end-to-end, not just
// this fake's own bookkeeping.
// `onWrite` (optional) — lets a test inspect exactly what deployViaSftp()
// actually uploaded, e.g. to confirm siteProfile reached renderStaticHtmlPage()
// end to end (site-aware PSEO rendering pass). Existing callers omit it,
// completely unaffected.
function makeFakeSshClientFactory({ hostKey = FAKE_HOST_KEY, statResult, statError, writeFileError, connectError, onWrite } = {}) {
  return () => {
    const emitter = new EventEmitter();
    emitter.connect = (opts) => {
      if (connectError) {
        queueMicrotask(() => emitter.emit('error', new Error(connectError)));
        return;
      }
      opts.hostVerifier(hostKey, (ok) => {
        if (ok) queueMicrotask(() => emitter.emit('ready'));
        else queueMicrotask(() => emitter.emit('error', new Error('Host key verification failed')));
      });
    };
    emitter.sftp = (cb) => {
      cb(null, {
        stat: (p, statCb) => {
          if (statError) return statCb(new Error(statError));
          statCb(null, statResult || { isDirectory: () => true });
        },
        writeFile: (p, data, writeCb) => {
          if (writeFileError) return writeCb(new Error(writeFileError));
          if (onWrite) onWrite(p, data);
          writeCb(null);
        },
      });
    };
    emitter.end = () => {};
    return emitter;
  };
}

// pageUrlTemplate included by default so every existing test below still
// reaches its OWN intended failure point (host-key mismatch, write failure,
// path-escape, etc.) rather than being short-circuited by the new
// pageUrlTemplate-required gate — see the dedicated "pageUrlTemplate is
// required" tests further down for that gate's own coverage.
const SFTP_BASE_CONFIG = {
  sshHost: 'my-vps.example',
  sshUsername: 'deploy',
  remotePath: '/var/www/pseo-pages',
  hostKeyFingerprint: CORRECT_FINGERPRINT,
  pageUrlTemplate: 'https://mysite.com/{filename}',
};

test('vps SFTP: computeSha256Fingerprint produces the standard OpenSSH "SHA256:<base64>" format, deterministically', () => {
  const fp1 = computeSha256Fingerprint(Buffer.from('some-key-bytes'));
  const fp2 = computeSha256Fingerprint(Buffer.from('some-key-bytes'));
  assert.match(fp1, /^SHA256:[A-Za-z0-9+/]+$/);
  assert.equal(fp1, fp2);
  assert.notEqual(fp1, computeSha256Fingerprint(Buffer.from('different-key-bytes')));
});

test('vps SFTP: resolveContainedRemoteFile builds <remotePath>/<slug>.html and refuses anything that would escape it', () => {
  assert.equal(resolveContainedRemoteFile('/var/www/pseo-pages', 'my-slug'), '/var/www/pseo-pages/my-slug.html');
  // A slug that somehow still contained traversal sequences (defense in
  // depth on top of slugifyForFile() already stripping them upstream).
  assert.equal(resolveContainedRemoteFile('/var/www/pseo-pages', '../../etc/passwd'), null);
});

// ---- resolveVpsPublicUrl() — the fix for the confirmed production bug:
// live-check was constructing "https://www.quickicp.com/var/www/quickicp-pseo/
// ai-company-search.html" (a filesystem path glued onto the domain) instead
// of "https://www.quickicp.com/ai-company-search" ----

test('vps SFTP: resolveVpsPublicUrl — the exact confirmed QuickICP regression (remotePath is filesystem, pageUrlTemplate is the public URL)', () => {
  const url = resolveVpsPublicUrl({ pageUrlTemplate: 'https://www.quickicp.com/{filename}', slug: 'ai-company-search' });
  // Clean extensionless URLs: {filename} no longer appends .html — the
  // physical file is still <slug>.html (resolveContainedRemoteFile(),
  // unchanged, see the test above), but the PUBLIC url is extensionless.
  // The hosting layer (Caddy) is what bridges "/ai-company-search" to the
  // physical "ai-company-search.html" file — this function never needs to
  // know that.
  assert.equal(url, 'https://www.quickicp.com/ai-company-search');
  // Must NEVER produce the malformed URL a filesystem-path fallback built.
  assert.notEqual(url, 'https://www.quickicp.com/var/www/quickicp-pseo/ai-company-search.html');
});

test('vps SFTP: resolveVpsPublicUrl — {filename} and {slug} now produce the IDENTICAL extensionless URL for the same slug (both placeholders collapsed to the bare slug)', () => {
  const viaFilename = resolveVpsPublicUrl({ pageUrlTemplate: 'https://mysite.com/insights/{filename}', slug: 'best-cnc-machining' });
  const viaSlug = resolveVpsPublicUrl({ pageUrlTemplate: 'https://mysite.com/insights/{slug}', slug: 'best-cnc-machining' });
  assert.equal(viaFilename, 'https://mysite.com/insights/best-cnc-machining');
  assert.equal(viaSlug, 'https://mysite.com/insights/best-cnc-machining');
  assert.equal(viaFilename, viaSlug);
});

test('vps SFTP: resolveVpsPublicUrl returns null with no template configured — never guesses a URL from remotePath', () => {
  assert.equal(resolveVpsPublicUrl({ pageUrlTemplate: null, slug: 'ai-company-search' }), null);
  assert.equal(resolveVpsPublicUrl({ pageUrlTemplate: undefined, slug: 'ai-company-search' }), null);
  assert.equal(resolveVpsPublicUrl({ pageUrlTemplate: '', slug: 'ai-company-search' }), null);
});

// ---- The bare-template regression: a pageUrlTemplate present but
// containing NEITHER {filename} nor {slug} previously made every published
// page silently resolve to the SAME (wrong) URL — confirmed in real
// production logs as pageUrlTemplate="https://quickicp.com/" always
// resolving to "https://quickicp.com/" (the homepage) regardless of slug.
// hasUrlPlaceholder()/resolveVpsPublicUrl() must now reject this instead of
// silently returning the unchanged template. ----

test('hasUrlPlaceholder: true for a template containing {filename} or {slug}, false for one containing neither', () => {
  assert.equal(hasUrlPlaceholder('https://example.com/{filename}'), true);
  assert.equal(hasUrlPlaceholder('https://example.com/insights/{slug}'), true);
  assert.equal(hasUrlPlaceholder('https://quickicp.com/'), false);
  assert.equal(hasUrlPlaceholder('https://quickicp.com'), false);
  assert.equal(hasUrlPlaceholder(null), false);
  assert.equal(hasUrlPlaceholder(undefined), false);
  assert.equal(hasUrlPlaceholder(''), false);
});

test('vps SFTP: resolveVpsPublicUrl — the exact confirmed bare-template production regression — a template with no placeholder is rejected (null), never returned unchanged', () => {
  // Before the fix this returned "https://quickicp.com/" verbatim,
  // identical for every slug — exactly the bug that made live-check poll
  // the homepage instead of the actual generated page.
  assert.equal(resolveVpsPublicUrl({ pageUrlTemplate: 'https://quickicp.com/', slug: 'best-way-to-find-procurement-manager-contacts' }), null);
  assert.equal(resolveVpsPublicUrl({ pageUrlTemplate: 'https://motsb2b.com/', slug: 'b2b-lead-generation-for-precision-component-manufacturers' }), null);
  // A template with literal text but still no placeholder at all — same rejection.
  assert.equal(resolveVpsPublicUrl({ pageUrlTemplate: 'https://example.com/blog', slug: 'x' }), null);
});

test('vps SFTP: resolveVpsPublicUrl still works correctly with {filename} and {slug} templates (no regression from the placeholder check)', () => {
  assert.equal(
    resolveVpsPublicUrl({ pageUrlTemplate: 'https://www.quickicp.com/{filename}', slug: 'ai-company-search' }),
    'https://www.quickicp.com/ai-company-search'
  );
  assert.equal(
    resolveVpsPublicUrl({ pageUrlTemplate: 'https://mysite.com/insights/{slug}', slug: 'best-cnc-machining' }),
    'https://mysite.com/insights/best-cnc-machining'
  );
});

test('vps SFTP: verifyVpsTarget requires an absolute remotePath, a fingerprint, and a private key before ever connecting', async () => {
  const missingPath = await verifyVpsTarget({ config: { ...SFTP_BASE_CONFIG, remotePath: 'relative/path' }, token: 'key' });
  assert.equal(missingPath.ok, false);
  assert.match(missingPath.error, /absolute/i);

  const missingFingerprint = await verifyVpsTarget({ config: { ...SFTP_BASE_CONFIG, hostKeyFingerprint: undefined }, token: 'key' });
  assert.equal(missingFingerprint.ok, false);
  assert.match(missingFingerprint.error, /fingerprint/i);

  const missingKey = await verifyVpsTarget({ config: SFTP_BASE_CONFIG, token: null });
  assert.equal(missingKey.ok, false);
  assert.match(missingKey.error, /private key/i);
});

test('vps SFTP: verifyVpsTarget requires pageUrlTemplate before ever connecting, with an error distinguishing it from remotePath', async () => {
  const { pageUrlTemplate, ...configWithoutTemplate } = SFTP_BASE_CONFIG;
  let connected = false;
  const sshClientFactory = () => {
    connected = true;
    return makeFakeSshClientFactory({})();
  };
  const result = await verifyVpsTarget({ config: configWithoutTemplate, token: 'fake-private-key-pem', sshClientFactory });
  assert.equal(result.ok, false);
  assert.match(result.error, /pageUrlTemplate/);
  assert.match(result.error, /filesystem/i);
  assert.match(result.error, /public/i);
  assert.equal(connected, false); // fails BEFORE ever opening an SSH connection
});

test('vps SFTP: verifyVpsTarget rejects a pageUrlTemplate with no {filename}/{slug} placeholder before ever connecting (bare-template regression)', async () => {
  let connected = false;
  const sshClientFactory = () => {
    connected = true;
    return makeFakeSshClientFactory({})();
  };
  const result = await verifyVpsTarget({
    config: { ...SFTP_BASE_CONFIG, pageUrlTemplate: 'https://quickicp.com/' },
    token: 'fake-private-key-pem',
    sshClientFactory,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /pageUrlTemplate/);
  assert.match(result.error, /\{filename\}/);
  assert.equal(connected, false); // fails BEFORE ever opening an SSH connection
});

test('vps SFTP: verifyVpsTarget succeeds when the host key matches and remotePath is a real directory', async () => {
  const sshClientFactory = makeFakeSshClientFactory({ statResult: { isDirectory: () => true } });
  const result = await verifyVpsTarget({ config: SFTP_BASE_CONFIG, token: 'fake-private-key-pem', sshClientFactory });
  assert.equal(result.ok, true);
  assert.equal(result.host, 'my-vps.example');
});

test('vps SFTP: verifyVpsTarget hard-refuses a host key that does not match the pinned fingerprint (anti-MITM guarantee, no TOFU)', async () => {
  const sshClientFactory = makeFakeSshClientFactory({ hostKey: Buffer.from('a-completely-different-host-key') });
  const result = await verifyVpsTarget({ config: SFTP_BASE_CONFIG, token: 'fake-private-key-pem', sshClientFactory });
  assert.equal(result.ok, false);
  assert.match(result.error, /verification/i);
});

test('vps SFTP: verifyVpsTarget fails cleanly when remotePath exists but is not a directory', async () => {
  const sshClientFactory = makeFakeSshClientFactory({ statResult: { isDirectory: () => false } });
  const result = await verifyVpsTarget({ config: SFTP_BASE_CONFIG, token: 'fake-private-key-pem', sshClientFactory });
  assert.equal(result.ok, false);
  assert.match(result.error, /not a directory/i);
});

test('vps SFTP: deployToVpsTarget uploads the rendered page via SFTP to the correct contained path (deployment success)', async () => {
  const sshClientFactory = makeFakeSshClientFactory({});
  const t = target('vps', { ...SFTP_BASE_CONFIG, pageUrlTemplate: 'https://mysite.com/insights/{slug}' });
  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'Best CNC Machining' }, content: SAMPLE_CONTENT, sshClientFactory });

  assert.equal(result.success, true);
  assert.equal(result.provider, 'vps');
  assert.equal(result.filePath, '/var/www/pseo-pages/best-cnc-machining.html');
  assert.equal(result.url, 'https://mysite.com/insights/best-cnc-machining');
});

// ---- Site-aware PSEO rendering pass — siteProfile.externalChrome must
// actually reach the uploaded HTML end to end through deployToVpsTarget() ----

test('vps SFTP: deployToVpsTarget threads siteProfile through to renderStaticHtmlPage() — captured chrome appears in the uploaded HTML', async () => {
  let uploadedHtml = null;
  const sshClientFactory = makeFakeSshClientFactory({ onWrite: (path, data) => { uploadedHtml = data.toString('utf8'); } });
  const t = target('vps', { ...SFTP_BASE_CONFIG, pageUrlTemplate: 'https://www.quickicp.com/{filename}' });
  const siteProfile = {
    externalChrome: {
      headerHtml: '<header><a href="/">QuickICP Home</a></header>',
      navHtml: null,
      footerHtml: '<footer>Copyright QuickICP</footer>',
      stylesheetUrls: ['https://www.quickicp.com/assets/styles.css'],
      fontUrls: [],
      logoUrl: null,
      assetBaseUrl: 'https://www.quickicp.com',
      designTokens: null,
    },
  };

  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'AI company search' }, content: SAMPLE_CONTENT, siteProfile, sshClientFactory });

  assert.equal(result.success, true);
  assert.ok(uploadedHtml, 'expected the uploaded HTML to have been captured');
  assert.match(uploadedHtml, /QuickICP Home/);
  assert.match(uploadedHtml, /Copyright QuickICP/);
  assert.match(uploadedHtml, /<link rel="stylesheet" href="https:\/\/www\.quickicp\.com\/assets\/styles\.css" \/>/);
});

test('vps SFTP: deployToVpsTarget threads project.company_name through to renderStaticHtmlPage() — used as the fallback header\'s visible text when the captured chrome has a footer but no header/logo (real bug fix: an empty <a> with nothing inside it was invisible to an actual visitor)', async () => {
  let uploadedHtml = null;
  const sshClientFactory = makeFakeSshClientFactory({ onWrite: (path, data) => { uploadedHtml = data.toString('utf8'); } });
  const t = target('vps', { ...SFTP_BASE_CONFIG, pageUrlTemplate: 'https://motsb2b.com/{filename}' });
  const siteProfile = {
    externalChrome: {
      headerHtml: null,
      navHtml: null,
      footerHtml: '<footer>Copyright MOTSB2B</footer>',
      stylesheetUrls: [],
      fontUrls: [],
      logoUrl: null,
      assetBaseUrl: 'https://motsb2b.com',
      designTokens: null,
    },
  };

  const result = await deployToVpsTarget({
    target: t,
    project: { company_name: 'MOTSB2B' },
    entry: { keyword: 'b2b lead generation agency in gurgaon' },
    content: SAMPLE_CONTENT,
    siteProfile,
    sshClientFactory,
  });

  assert.equal(result.success, true);
  assert.ok(uploadedHtml, 'expected the uploaded HTML to have been captured');
  assert.match(uploadedHtml, /pseo-fallback-header/);
  assert.match(uploadedHtml, /<span[^>]*>MOTSB2B<\/span>/);
});

test('vps SFTP: deployToVpsTarget with no siteProfile still uploads the original fallback template unchanged (regression)', async () => {
  let uploadedHtml = null;
  const sshClientFactory = makeFakeSshClientFactory({ onWrite: (path, data) => { uploadedHtml = data.toString('utf8'); } });
  const t = target('vps', { ...SFTP_BASE_CONFIG, pageUrlTemplate: 'https://mysite.com/{filename}' });

  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'x' }, content: SAMPLE_CONTENT, sshClientFactory });

  assert.equal(result.success, true);
  assert.match(uploadedHtml, /class="pseo-page"/);
  assert.ok(!uploadedHtml.includes('pseo-generated-content'));
});

// ---- The exact confirmed production regression: SFTP writes to a
// FILESYSTEM path, but the reported `url` must be the real PUBLIC URL, never
// that filesystem path concatenated onto the domain ----

test('vps SFTP: deployToVpsTarget — QuickICP regression — remotePath is filesystem, pageUrlTemplate resolves the real public URL', async () => {
  const sshClientFactory = makeFakeSshClientFactory({});
  const t = target('vps', {
    sshHost: '72.60.99.90',
    sshUsername: 'deploy',
    remotePath: '/var/www/quickicp-pseo',
    hostKeyFingerprint: CORRECT_FINGERPRINT,
    pageUrlTemplate: 'https://www.quickicp.com/{filename}',
  });
  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'AI company search' }, content: SAMPLE_CONTENT, sshClientFactory });

  assert.equal(result.success, true);
  // The PHYSICAL file is unaffected by the extensionless-URL change — still
  // written and reported as a real .html file on disk.
  assert.equal(result.filePath, '/var/www/quickicp-pseo/ai-company-search.html');
  // The PUBLIC url is now extensionless — the hosting layer (Caddy) is what
  // internally maps "/ai-company-search" to the physical .html file; this
  // adapter never claims a .html url is required for it to be reachable.
  assert.equal(result.url, 'https://www.quickicp.com/ai-company-search');
  assert.notEqual(result.url, 'https://www.quickicp.com/var/www/quickicp-pseo/ai-company-search.html');
});

test('vps SFTP: deployToVpsTarget refuses to publish when no pageUrlTemplate is configured, without ever opening an SSH connection', async () => {
  const { pageUrlTemplate, ...configWithoutTemplate } = SFTP_BASE_CONFIG;
  let connected = false;
  const sshClientFactory = () => {
    connected = true;
    return makeFakeSshClientFactory({})();
  };
  const t = target('vps', configWithoutTemplate);
  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'x' }, content: SAMPLE_CONTENT, sshClientFactory });

  assert.equal(result.success, false);
  assert.equal(result.url, null);
  assert.match(result.message, /pageUrlTemplate/);
  assert.match(result.message, /filesystem/i);
  // Fails instantly, BEFORE the wasted 8-minute live-check the old code
  // guaranteed — proven here by confirming no SSH connection (and therefore
  // no upload) was ever attempted.
  assert.equal(connected, false);
});

test('vps SFTP: deployToVpsTarget refuses to publish when pageUrlTemplate has no {filename}/{slug} placeholder, without ever opening an SSH connection (bare-template regression)', async () => {
  let connected = false;
  const sshClientFactory = () => {
    connected = true;
    return makeFakeSshClientFactory({})();
  };
  const t = target('vps', { ...SFTP_BASE_CONFIG, pageUrlTemplate: 'https://quickicp.com/' });
  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'best way to find procurement manager contacts' }, content: SAMPLE_CONTENT, sshClientFactory });

  assert.equal(result.success, false);
  assert.equal(result.url, null);
  assert.match(result.message, /pageUrlTemplate/);
  assert.match(result.message, /\{filename\}/);
  // Same "fail before ever touching SSH" guarantee as the missing-template
  // case above — no upload, no wasted 8-minute live-check against the wrong
  // (bare-homepage) URL this config would otherwise have produced.
  assert.equal(connected, false);
});

test('vps SFTP: deployToVpsTarget never uploads anything when the host key does not match (fails before any write)', async () => {
  const sshClientFactory = makeFakeSshClientFactory({ hostKey: Buffer.from('wrong-key') });
  const t = target('vps', SFTP_BASE_CONFIG);
  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'x' }, content: SAMPLE_CONTENT, sshClientFactory });
  assert.equal(result.success, false);
  assert.match(result.message, /SSH connection/i);
});

test('vps SFTP: deployToVpsTarget fails cleanly (never throws) when the SFTP write itself fails (deployment failure)', async () => {
  const sshClientFactory = makeFakeSshClientFactory({ writeFileError: 'Permission denied' });
  const t = target('vps', SFTP_BASE_CONFIG);
  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'x' }, content: SAMPLE_CONTENT, sshClientFactory });
  assert.equal(result.success, false);
  assert.match(result.message, /Permission denied/);
});

test('vps SFTP: deployToVpsTarget refuses to write when the computed path would escape remotePath, without ever connecting', async () => {
  let connected = false;
  const sshClientFactory = () => {
    connected = true;
    return makeFakeSshClientFactory({})();
  };
  // slugifyForFile() already strips traversal characters from a real
  // keyword, so this simulates the defense-in-depth path being the ONLY
  // thing standing between a hypothetical bad slug and an out-of-bounds
  // write — confirmed by using an empty remotePath that resolveContainedRemoteFile
  // itself rejects the shape of.
  const t = target('vps', { ...SFTP_BASE_CONFIG, remotePath: '' });
  const result = await deployToVpsTarget({ target: t, entry: { keyword: 'x' }, content: SAMPLE_CONTENT, sshClientFactory });
  assert.equal(result.success, false);
  assert.match(result.message, /escaped/i);
  assert.equal(connected, false);
});

// ============================================================================
// WordPress adapter
// ============================================================================

test('wordpress: verifyWordpressTarget fails with missing credentials (no username)', async () => {
  const result = await verifyWordpressTarget({ config: { siteUrl: 'https://myshop.example' }, token: 'app-password' });
  assert.equal(result.ok, false);
  assert.match(result.error, /username/i);
});

test('wordpress: verifyWordpressTarget fails with invalid credentials (401)', async () => {
  const fetchImpl = async () => jsonRes(401, {});
  const result = await verifyWordpressTarget({
    config: { siteUrl: 'https://myshop.example', username: 'admin' },
    token: 'wrong-app-password',
    fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /rejected/i);
});

test('wordpress: verifyWordpressTarget rejects an account with no publishing role', async () => {
  const fetchImpl = async () => jsonRes(200, { id: 7, slug: 'reader', roles: ['subscriber'] });
  const result = await verifyWordpressTarget({
    config: { siteUrl: 'https://myshop.example', username: 'reader' },
    token: 'app-password',
    fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /does not appear to have permission/i);
});

test('wordpress: verifyWordpressTarget succeeds for an authorized editor/administrator account', async () => {
  const fetchImpl = async () => jsonRes(200, { id: 1, slug: 'admin', roles: ['administrator'] });
  const result = await verifyWordpressTarget({
    config: { siteUrl: 'https://myshop.example', username: 'admin' },
    token: 'app-password',
    fetchImpl,
  });
  assert.equal(result.ok, true);
});

test('wordpress: deployToWordpressTarget creates a new post and returns its real permalink (deployment success)', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts?.method });
    if (url.includes('/posts?slug=')) return jsonRes(200, []); // no existing post
    return jsonRes(201, { id: 55, link: 'https://myshop.example/best-cnc-machining-services/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const result = await deployToWordpressTarget({ target: t, entry: { keyword: 'Best CNC Machining Services' }, content: SAMPLE_CONTENT, fetchImpl });

  assert.equal(result.success, true);
  assert.equal(result.provider, 'wordpress');
  assert.equal(result.url, 'https://myshop.example/best-cnc-machining-services/');
  assert.match(result.message, /Created/);
});

test('wordpress: deployToWordpressTarget updates the existing post in place on republish (idempotent)', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, [{ id: 55 }]); // existing post found
    return jsonRes(200, { id: 55, link: 'https://myshop.example/best-cnc-machining-services/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const result = await deployToWordpressTarget({ target: t, entry: { keyword: 'Best CNC Machining Services' }, content: SAMPLE_CONTENT, fetchImpl });
  assert.equal(result.success, true);
  assert.match(result.message, /Updated/);
});

test('wordpress: the posted post title is the title-cased primary keyword, never the AI-generated content.meta.title (SEO manager fix — WordPress renders this title as the H1)', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(201, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const content = { ...SAMPLE_CONTENT, meta: { ...SAMPLE_CONTENT.meta, title: 'What Does a Manufacturing Growth Gap Look Like?' } };
  await deployToWordpressTarget({
    target: t,
    entry: { keyword: 'how to identify growth gaps in a manufacturing business' },
    content,
    fetchImpl,
  });
  assert.equal(postedBody.title, 'How to Identify Growth Gaps in a Manufacturing Business');
});

test('wordpress: the posted post title preserves an all-caps acronym from entry.keyword (Bug #2 fix — confirmed production regression)', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(201, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  await deployToWordpressTarget({ target: t, entry: { keyword: 'AI company search' }, content: SAMPLE_CONTENT, fetchImpl });
  assert.equal(postedBody.title, 'AI Company Search');
});

// ---- Rank Math SEO metadata (generic — every WordPress target) ----

test('wordpress: payload includes rank_math_title/description/focus_keyword mapped from content.meta', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(201, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const content = {
    ...SAMPLE_CONTENT,
    meta: { title: 'Best CNC Machining Services', description: 'A guide to CNC machining.', primaryKeyword: 'cnc machining services' },
  };
  await deployToWordpressTarget({ target: t, entry: { keyword: 'cnc machining services' }, content, fetchImpl });

  assert.ok(postedBody.meta, 'expected a meta object on the payload');
  assert.equal(postedBody.meta.rank_math_title, 'Best CNC Machining Services');
  assert.equal(postedBody.meta.rank_math_description, 'A guide to CNC machining.');
  assert.equal(postedBody.meta.rank_math_focus_keyword, 'cnc machining services');
});

test('wordpress: rank_math_title maps specifically from content.meta.title (independent of the post title field, which stays keyword-derived)', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(201, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const content = { ...SAMPLE_CONTENT, meta: { title: 'A Distinct SEO-Optimized Title', description: 'A guide.', primaryKeyword: 'x' } };
  await deployToWordpressTarget({ target: t, entry: { keyword: 'cnc machining services' }, content, fetchImpl });

  // The visible post title stays the title-cased keyword (existing, unchanged
  // behavior — see the "posted post title" tests above); rank_math_title is
  // independently the AI-written content.meta.title, never conflated.
  assert.equal(postedBody.title, 'Cnc Machining Services');
  assert.equal(postedBody.meta.rank_math_title, 'A Distinct SEO-Optimized Title');
});

test('wordpress: rank_math_description maps from content.meta.description', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(201, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const content = { ...SAMPLE_CONTENT, meta: { title: 'x', description: 'Precision CNC machining for aerospace clients.', primaryKeyword: 'x' } };
  await deployToWordpressTarget({ target: t, entry: { keyword: 'x' }, content, fetchImpl });

  assert.equal(postedBody.meta.rank_math_description, 'Precision CNC machining for aerospace clients.');
});

test('wordpress: rank_math_focus_keyword maps from content.meta.primaryKeyword', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(201, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const content = { ...SAMPLE_CONTENT, meta: { title: 'x', description: 'x', primaryKeyword: 'end-of-line packaging automation' } };
  await deployToWordpressTarget({ target: t, entry: { keyword: 'x' }, content, fetchImpl });

  assert.equal(postedBody.meta.rank_math_focus_keyword, 'end-of-line packaging automation');
});

test('wordpress: missing content.meta values are omitted from the meta object, never replaced with a fake/fallback value', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(201, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  // SAMPLE_CONTENT.meta has title/description but no primaryKeyword at all.
  await deployToWordpressTarget({ target: t, entry: { keyword: 'cnc machining services' }, content: SAMPLE_CONTENT, fetchImpl });

  assert.equal(postedBody.meta.rank_math_title, 'Best CNC Machining Services');
  assert.equal(postedBody.meta.rank_math_description, 'A guide.');
  assert.ok(!('rank_math_focus_keyword' in postedBody.meta), 'a missing primaryKeyword must never produce a fake focus keyword');
});

test('wordpress: content.meta entirely absent (no title/description/primaryKeyword at all) omits the meta key from the payload entirely', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(201, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const content = { ...SAMPLE_CONTENT, meta: {} };
  await deployToWordpressTarget({ target: t, entry: { keyword: 'x' }, content, fetchImpl });

  assert.ok(!('meta' in postedBody), 'no meta key at all should be sent when there is nothing real to send');
});

test('wordpress: republishing after content.meta changes sends the NEW rank_math_* values, not stale ones (regeneration/edit sync)', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, [{ id: 55 }]); // existing post — this is a republish
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(200, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const updatedContent = {
    ...SAMPLE_CONTENT,
    meta: { title: 'Freshly Regenerated Title', description: 'Freshly regenerated description.', primaryKeyword: 'freshly regenerated keyword' },
  };
  const result = await deployToWordpressTarget({ target: t, entry: { keyword: 'cnc machining services' }, content: updatedContent, fetchImpl });

  assert.match(result.message, /Updated/);
  assert.equal(postedBody.meta.rank_math_title, 'Freshly Regenerated Title');
  assert.equal(postedBody.meta.rank_math_description, 'Freshly regenerated description.');
  assert.equal(postedBody.meta.rank_math_focus_keyword, 'freshly regenerated keyword');
});

// ---- Rank Math persistence via rankmath/v1/updateMeta (Option A) ----
// A fake WordPress that behaves like the real one: POST /wp/v2/posts IGNORES
// unregistered `meta` keys (WP_REST_Meta_Fields only writes registered ones,
// and Rank Math registers none), and only rankmath/v1/updateMeta writes to
// the stored post meta.

const RM_META = {
  title: 'How Do Manufacturers Select Water Conditioning Systems?',
  description: 'Learn how to select water conditioning systems for manufacturing.',
  primaryKeyword: 'water conditioning systems for manufacturing',
};

function fakeWordpress({ existingId = null, rankMath = 'ok', pageHtml = null, postId = 209 } = {}) {
  const state = { postMeta: {}, rankMathCalls: [], postRequests: [], pageFetches: [], post: {} };
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (url.includes('/posts?slug=')) return jsonRes(200, existingId ? [{ id: existingId }] : []);
    if (url.includes('/categories')) return jsonRes(200, [{ id: 3 }]);
    if (url.includes('/wp-json/wp/v2/posts') && method === 'POST') {
      state.postRequests.push({ url, body: JSON.parse(opts.body), auth: opts.headers?.Authorization });
      Object.assign(state.post, JSON.parse(opts.body)); // the live page shows the latest title/content
      // unregistered meta silently ignored — nothing written to state.postMeta
      return jsonRes(existingId ? 200 : 201, { id: postId, link: 'https://myshop.example/x/', meta: { footnotes: '' } });
    }
    if (url.endsWith('/wp-json/rankmath/v1/updateMeta')) {
      const body = JSON.parse(opts.body);
      state.rankMathCalls.push({ body, auth: opts.headers?.Authorization });
      if (rankMath === 'network') throw new Error('socket hang up');
      if (rankMath === 'no_route') return jsonRes(404, { code: 'rest_no_route', message: 'No route was found matching the URL and request method.' });
      if (rankMath === 'forbidden') return jsonRes(403, { code: 'rest_cannot_edit', message: 'Sorry, you are not allowed to edit this post.' });
      for (const [k, v] of Object.entries(body.meta)) state.postMeta[k] = v;
      return jsonRes(200, { slug: 'x', schemas: [] });
    }
    if (url.startsWith('https://myshop.example/x/')) {
      state.pageFetches.push(url);
      const head =
        pageHtml ??
        `<title>${state.postMeta.rank_math_title || 'X - Site'}</title><meta name="description" content="${state.postMeta.rank_math_description || 'auto excerpt'}"/>`;
      const html = `<html><head>${head}</head><body><h1 class="entry-title">${state.post.title || ''}</h1>${state.post.content || ''}</body></html>`;
      return { ok: true, status: 200, text: async () => html };
    }
    throw new Error(`unmocked ${method} ${url}`);
  };
  return { fetchImpl, state };
}

const rmTarget = () => target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });

test('wordpress/rank math: create — the values are actually persisted via rankmath/v1/updateMeta, even though the posts request drops them (regression for the silent-drop bug)', async () => {
  const { fetchImpl, state } = fakeWordpress();
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: RM_META.primaryKeyword }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });

  assert.equal(result.success, true);
  assert.equal(state.rankMathCalls.length, 1);
  assert.deepEqual(state.rankMathCalls[0].body, {
    objectType: 'post',
    objectID: 209,
    meta: { rank_math_title: RM_META.title, rank_math_description: RM_META.description, rank_math_focus_keyword: RM_META.primaryKeyword },
  });
  assert.ok(state.rankMathCalls[0].auth?.startsWith('Basic '), 'same application-password auth as the post request');
  assert.deepEqual(state.postMeta, {
    rank_math_title: RM_META.title,
    rank_math_description: RM_META.description,
    rank_math_focus_keyword: RM_META.primaryKeyword,
  });
  assert.equal(result.deploymentId, 209);
  assert.equal(result.seoMeta.status, 'saved');
  assert.equal(result.seoMeta.verified, true);
  assert.match(result.message, /Rank Math SEO metadata saved/);
});

test('wordpress/rank math: update (republish) — updateMeta targets the existing post id with the new values', async () => {
  const { fetchImpl, state } = fakeWordpress({ existingId: 55, postId: 55 });
  const content = { ...SAMPLE_CONTENT, meta: { title: 'New Title', description: 'New description.', primaryKeyword: 'new keyword' } };
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content, fetchImpl });

  assert.equal(result.success, true);
  assert.match(result.message, /Updated/);
  assert.ok(state.postRequests[0].url.endsWith('/wp-json/wp/v2/posts/55'));
  assert.equal(state.rankMathCalls.length, 1);
  assert.equal(state.rankMathCalls[0].body.objectID, 55);
  assert.equal(state.postMeta.rank_math_title, 'New Title');
});

test('wordpress/rank math: empty or missing fields are never sent to updateMeta (an empty value would DELETE the stored key)', async () => {
  const { fetchImpl, state } = fakeWordpress();
  const content = { ...SAMPLE_CONTENT, meta: { title: 'Only A Title', description: '   ', primaryKeyword: '' } };
  await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content, fetchImpl });

  assert.deepEqual(state.rankMathCalls[0].body.meta, { rank_math_title: 'Only A Title' });
});

test('wordpress/rank math: no SEO values at all — no updateMeta request is made', async () => {
  const { fetchImpl, state } = fakeWordpress();
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: {} }, fetchImpl });

  assert.equal(result.success, true);
  assert.equal(state.rankMathCalls.length, 0);
});

test('wordpress/rank math: updateMeta rejected (403) — the publish still succeeds (post is live) with a short warning', async () => {
  const { fetchImpl } = fakeWordpress({ rankMath: 'forbidden' });
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });

  assert.equal(result.success, true);
  assert.equal(result.warning, 'SEO metadata not saved (Rank Math: HTTP 403).');
  assert.equal(result.seoMeta.status, 'failed');
  assert.equal(result.deploymentId, 209);
  assert.equal(result.url, 'https://myshop.example/x/');
  assert.match(result.message, /Rank Math SEO metadata .* was NOT saved/);
  assert.match(result.message, /HTTP 403: Sorry, you are not allowed to edit this post/);
  assert.match(result.message, /Re-publish to retry/);
});

test('wordpress/rank math: updateMeta network error — the publish succeeds with a warning, never throws', async () => {
  const { fetchImpl } = fakeWordpress({ rankMath: 'network' });
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });

  assert.equal(result.success, true);
  assert.equal(result.warning, 'SEO metadata not saved (Rank Math: endpoint unreachable).');
  assert.match(result.message, /socket hang up/);
});

test('wordpress/rank math: Rank Math not active (rest_no_route) — publish still succeeds, the skip is stated in the result', async () => {
  const { fetchImpl, state } = fakeWordpress({ rankMath: 'no_route' });
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });

  assert.equal(result.success, true);
  assert.equal(result.seoMeta.status, 'skipped');
  assert.match(result.message, /not saved: Rank Math REST endpoint not found/);
  // SCRUM-162: the live page IS read back for its meta description, since
  // another SEO plugin may print it from the excerpt.
  assert.equal(state.pageFetches.filter((u) => u.includes('pseo_verify=')).length, 1);
});

test('wordpress/rank math: WordPress returns no post id — the metadata cannot be saved; the publish succeeds with a warning', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (url.includes('/categories')) return jsonRes(200, [{ id: 3 }]);
    return jsonRes(201, { link: 'https://myshop.example/x/' });
  };
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });

  assert.equal(result.success, true);
  assert.equal(result.url, 'https://myshop.example/x/');
  assert.match(result.warning, /SEO metadata not saved/);
  assert.match(result.message, /no post ID/);
});

test('wordpress/rank math: read-back mismatch (e.g. a stale page cache) is a warning, not a failure', async () => {
  const { fetchImpl, state } = fakeWordpress({ pageHtml: '<title>Stale Cached Title - Site</title><meta name="description" content="auto excerpt"/>' });
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });

  assert.equal(result.success, true);
  assert.equal(result.seoMeta.status, 'saved');
  assert.equal(result.seoMeta.verified, false);
  assert.match(result.message, /warning: live page does not show the saved SEO values yet/);
  assert.ok(state.pageFetches.some((u) => /[?&]pseo_verify=\d+/.test(u)), 'read-back bypasses page caches with a query string');
});

test('wordpress/rank math: checkRankMathInHtml decodes HTML entities and ignores whitespace differences', () => {
  const html = '<head><title>Water &amp; Scale Control | PV WCS</title>\n<meta name="description" content="Chemical-free   scale&#039;s control."/></head>';
  assert.deepEqual(checkRankMathInHtml(html, { rank_math_title: 'Water & Scale Control | PV WCS', rank_math_description: "Chemical-free scale's control." }), []);
  assert.equal(checkRankMathInHtml(html, { rank_math_title: 'Different Title' }).length, 1);
  assert.deepEqual(checkRankMathInHtml(html, { rank_math_focus_keyword: 'not in html' }), []);
});

// ---- Site-aware PSEO rendering pass — WordPress must NEVER receive
// captured header/footer/nav markup, even when a siteProfile carrying it is
// passed through the generic publishViaTarget()-style dispatch. WordPress's
// own active theme already supplies the site's chrome for every post
// regardless of what created it — injecting captured chrome into post
// content would duplicate that theme's header/footer, not preserve it. ----

test('wordpress: deployToWordpressTarget ignores siteProfile.externalChrome entirely — no captured header/nav/footer markup ever reaches the posted content', async () => {
  let postedBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    if (opts?.body && url.includes('/wp/v2/posts')) postedBody = JSON.parse(opts.body);
    return jsonRes(201, { id: 55, link: 'https://myshop.example/x/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const siteProfile = {
    externalChrome: {
      headerHtml: '<header id="captured-header-marker">Distinctive Site Header</header>',
      navHtml: '<nav id="captured-nav-marker">Distinctive Nav</nav>',
      footerHtml: '<footer id="captured-footer-marker">Distinctive Site Footer</footer>',
      stylesheetUrls: ['https://myshop.example/styles.css'],
      fontUrls: [],
      logoUrl: 'https://myshop.example/logo.png',
      assetBaseUrl: 'https://myshop.example',
      designTokens: null,
    },
  };

  // deployToWordpressTarget()'s own signature doesn't even accept
  // siteProfile — passed here anyway (as an extra, ignored property) to
  // prove that even if the generic dispatch forwards it, nothing here reads
  // it. See publishTargets.js's publishViaTarget() for the real dispatch.
  await deployToWordpressTarget({ target: t, entry: { keyword: 'x' }, content: SAMPLE_CONTENT, siteProfile, fetchImpl });

  assert.ok(!postedBody.content.includes('captured-header-marker'));
  assert.ok(!postedBody.content.includes('captured-nav-marker'));
  assert.ok(!postedBody.content.includes('captured-footer-marker'));
  assert.ok(!postedBody.content.includes('Distinctive Site Header'));
  assert.ok(!postedBody.content.includes('Distinctive Site Footer'));
  assert.ok(!postedBody.content.includes('<header'));
  assert.ok(!postedBody.content.includes('<footer'));
});

test('wordpress: deployToWordpressTarget fails cleanly when WordPress rejects the publish request (deployment failure)', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []);
    return jsonRes(400, { message: 'rest_invalid_param' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const result = await deployToWordpressTarget({ target: t, entry: { keyword: 'x' }, content: SAMPLE_CONTENT, fetchImpl });
  assert.equal(result.success, false);
  assert.match(result.message, /rest_invalid_param/);
});

// ---- WordPress redirect/Authorization-header fix ----
// Root cause (confirmed): a plain fetch() auto-follows redirects, and the
// Fetch spec strips the Authorization header on any cross-origin redirect
// hop (http->https, non-www<->www both count) — a real WordPress site
// redirecting this way would silently arrive unauthenticated and get
// misreported as "invalid credentials." fetchWithAuth() follows redirects
// manually, re-attaching the identical headers on every hop.

test('wordpress: verifyWordpressTarget refuses a non-https site URL up front, before any request', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return jsonRes(200, {});
  };
  const result = await verifyWordpressTarget({ config: { siteUrl: 'http://myshop.example', username: 'admin' }, token: 'app-password', fetchImpl });
  assert.equal(result.ok, false);
  assert.match(result.error, /https/i);
  assert.equal(called, false);
});

test('wordpress: fetchWithAuth follows a redirect chain and re-attaches the identical Authorization header on every hop', async () => {
  const seenAuthHeaders = [];
  const seenUrls = [];
  const fetchImpl = async (url, opts) => {
    seenUrls.push(url);
    seenAuthHeaders.push(opts.headers?.Authorization);
    if (url === 'https://myshop.example/wp-json/wp/v2/users/me?context=edit') {
      return redirectRes(301, 'https://www.myshop.example/wp-json/wp/v2/users/me?context=edit');
    }
    return jsonRes(200, { id: 1, slug: 'admin', roles: ['administrator'] });
  };
  const { res, finalUrl } = await fetchWithAuth('https://myshop.example/wp-json/wp/v2/users/me?context=edit', {
    headers: { Authorization: 'Basic dGVzdA==' },
    fetchImpl,
  });
  assert.equal(res.status, 200);
  assert.equal(finalUrl, 'https://www.myshop.example/wp-json/wp/v2/users/me?context=edit');
  assert.deepEqual(seenUrls, [
    'https://myshop.example/wp-json/wp/v2/users/me?context=edit',
    'https://www.myshop.example/wp-json/wp/v2/users/me?context=edit',
  ]);
  assert.deepEqual(seenAuthHeaders, ['Basic dGVzdA==', 'Basic dGVzdA==']);
});

test('wordpress: verifyWordpressTarget succeeds end-to-end through a redirect, with Authorization preserved on every hop', async () => {
  const seenAuthHeaders = [];
  let hop = 0;
  const fetchImpl = async (url, opts) => {
    seenAuthHeaders.push(opts.headers.Authorization);
    hop++;
    if (hop === 1) return redirectRes(301, 'https://www.myshop.example/wp-json/wp/v2/users/me?context=edit');
    return jsonRes(200, { id: 1, slug: 'admin', roles: ['administrator'] });
  };
  const result = await verifyWordpressTarget({ config: { siteUrl: 'https://myshop.example', username: 'admin' }, token: 'app-password', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(seenAuthHeaders.length, 2);
  assert.equal(seenAuthHeaders[0], seenAuthHeaders[1]);
});

test('wordpress: deployToWordpressTarget preserves Authorization across a redirect on the publish request itself', async () => {
  const seenAuthHeaders = [];
  const fetchImpl = async (url, opts) => {
    if (url.includes('/posts?slug=')) return jsonRes(200, []); // no existing post — not the request under test
    if (url.includes('/categories')) return jsonRes(200, [{ id: 1 }]); // category assignment — not the request under test
    if (url.includes('/rankmath/') || url.includes('pseo_verify=')) return jsonRes(200, {}); // Rank Math save / read-back — not the request under test
    seenAuthHeaders.push(opts.headers.Authorization);
    if (url === 'https://myshop.example/wp-json/wp/v2/posts') {
      return redirectRes(301, 'https://www.myshop.example/wp-json/wp/v2/posts');
    }
    return jsonRes(201, { id: 55, link: 'https://www.myshop.example/best-cnc-machining-services/' });
  };
  const t = target('wordpress', { siteUrl: 'https://myshop.example', username: 'admin' });
  const result = await deployToWordpressTarget({ target: t, entry: { keyword: 'Best CNC Machining Services' }, content: SAMPLE_CONTENT, fetchImpl });
  assert.equal(result.success, true);
  assert.equal(result.url, 'https://www.myshop.example/best-cnc-machining-services/');
  assert.equal(seenAuthHeaders.length, 2);
  assert.equal(seenAuthHeaders[0], seenAuthHeaders[1]);
});

test('wordpress: fetchWithAuth rejects an excessive redirect chain / loop instead of hanging', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return redirectRes(302, 'https://myshop.example/wp-json/wp/v2/users/me?context=edit');
  };
  await assert.rejects(
    () => fetchWithAuth('https://myshop.example/wp-json/wp/v2/users/me?context=edit', { headers: {}, fetchImpl }),
    /too many redirects/i
  );
  assert.equal(calls, 6); // the initial request + MAX_REDIRECTS (5) followed hops
});

test('wordpress: fetchWithAuth refuses a redirect that lands on a non-https URL rather than downgrading transport security', async () => {
  const fetchImpl = async () => redirectRes(301, 'http://myshop.example/wp-json/wp/v2/users/me?context=edit');
  await assert.rejects(
    () => fetchWithAuth('https://myshop.example/wp-json/wp/v2/users/me?context=edit', { headers: {}, fetchImpl }),
    /https/i
  );
});

// ============================================================================
// Registry dispatch (publishTargets.js) + GitHub regression
// ============================================================================

test('registry: verifyTargetCredentials dispatches "vercel"/"vps"/"wordpress" to their own adapters', async () => {
  const result = await verifyTargetCredentials({ method: 'vercel', config: {}, token: null });
  assert.equal(result.ok, false); // missing projectId — proves it reached verifyVercelTarget, not a generic error
  assert.match(result.error, /project ID/i);
});

test('registry: verifyTargetCredentials still rejects a genuinely unsupported method', async () => {
  const result = await verifyTargetCredentials({ method: 'ftp', config: {}, token: 'x' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Unsupported/);
});

test('registry: publishViaTarget still throws for a genuinely unsupported method', async () => {
  await assert.rejects(() => publishViaTarget({ target: { method: 'ftp', config: {} }, project: {}, entry: {}, content: {}, blueprint: {} }), /Unsupported/);
});

test('SUPPORTED_METHODS now includes every Final Stage adapter alongside the original github method', () => {
  assert.deepEqual(SUPPORTED_METHODS, ['github', 'nextjs', 'vercel', 'vps', 'wordpress', 's3']);
});

test('GitHub regression: verifyTargetCredentials("github") still works unchanged through the registry dispatch', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => ({ default_branch: 'main', full_name: 'acme/site', private: true, permissions: { push: true } }),
  }));
  const result = await verifyTargetCredentials({ method: 'github', config: { owner: 'acme', repo: 'site' }, token: 'ghp_x' });
  assert.equal(result.ok, true);
  assert.equal(result.fullName, 'acme/site');
});

test('GitHub regression: verifyTargetCredentials("github") still fails cleanly on a token without push access', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => ({ default_branch: 'main', full_name: 'acme/site', private: true, permissions: { push: false } }),
  }));
  const result = await verifyTargetCredentials({ method: 'github', config: { owner: 'acme', repo: 'site' }, token: 'ghp_x' });
  assert.equal(result.ok, false);
  assert.match(result.error, /write \(push\) access/i);
});

// ---- SCRUM-162: meta description on WordPress sites ----

test('wordpress: the meta description is also sent as the post excerpt (SEO plugins fall back to it)', async () => {
  const { fetchImpl, state } = fakeWordpress();
  await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });
  assert.equal(state.postRequests[0].body.excerpt, RM_META.description);
});

test('wordpress: no Rank Math and no description on the live page -> a clear warning on the page', async () => {
  const { fetchImpl } = fakeWordpress({ rankMath: 'no_route', pageHtml: '<title>X</title>' });
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });
  assert.equal(result.success, true);
  assert.match(result.warning, /No meta description on the live page.*Install Rank Math/);
});

test('wordpress: no Rank Math but another SEO plugin prints the description -> no warning', async () => {
  const { fetchImpl } = fakeWordpress({ rankMath: 'no_route', pageHtml: `<title>X</title><meta name="description" content="${RM_META.description}">` });
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });
  assert.equal(result.warning, undefined);
});

test('wordpress: Rank Math saved but the live page shows a different description -> warning on the page', async () => {
  const { fetchImpl } = fakeWordpress({ pageHtml: `<title>${RM_META.title}</title>` });
  const result = await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta: RM_META }, fetchImpl });
  assert.match(result.warning, /not showing on the live page yet.*meta description is "\(none\)"/);
});

test('SCRUM-147: Rank Math gets the focus keyword followed by the other keywords', async () => {
  const { fetchImpl, state } = fakeWordpress();
  const meta = { ...RM_META, secondaryKeywords: ['water softener for factories', 'industrial RO, plant'] };
  await deployToWordpressTarget({ target: rmTarget(), entry: { keyword: 'x' }, content: { ...SAMPLE_CONTENT, meta }, fetchImpl });
  assert.equal(state.rankMathCalls[0].body.meta.rank_math_focus_keyword, `${RM_META.primaryKeyword},water softener for factories,industrial RO plant`);
});
