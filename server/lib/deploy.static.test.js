import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DEPLOY_SERVICE_URL = 'http://deploy.test';
process.env.DEPLOY_SERVICE_TOKEN = 'x';
process.env.GITHUB_TOKEN = 'gh';
process.env.SUPABASE_URL ||= 'http://supabase.test';
process.env.SUPABASE_KEY ||= 'x';
const { deployViaVpsService, isMissingPackageJsonError } = await import('./deploy.js');

// A fake GitHub repo (`files`: path -> text; `repo: 'error'` = GitHub unreachable)
// plus the deploy service's replies.
function fakeFetch({ files = {}, repo = 'ok', deployReplies }) {
  const deployBodies = [];
  const fetchImpl = async (url, opts) => {
    if (url.startsWith('https://api.github.com/')) {
      if (repo === 'error') throw new Error('offline');
      const path = decodeURIComponent(new URL(url).pathname.split('/contents/')[1] || '').replace(/\/+$/, '');
      if (path in files) return { ok: true, status: 200, text: async () => files[path] };
      const prefix = path ? `${path}/` : '';
      const names = Object.keys(files).filter((f) => f.startsWith(prefix) && !f.slice(prefix.length).includes('/'));
      if (!names.length) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => names.map((f) => ({ type: 'file', name: f.slice(prefix.length) })) };
    }
    deployBodies.push(JSON.parse(opts.body));
    const reply = deployReplies.shift();
    return { ok: reply.ok, status: reply.ok ? 200 : 500, json: async () => reply };
  };
  return { fetchImpl, deployBodies };
}
const pkg = (scripts, extra = {}) => JSON.stringify({ scripts, ...extra });

test('repo without package.json is deployed with static:true', async () => {
  const { fetchImpl, deployBodies } = fakeFetch({ files: { 'index.html': '<html>' }, deployReplies: [{ ok: true, liveUrl: 'https://a' }] });
  const r = await deployViaVpsService({ repoFullName: 'o/client-a', slug: 'a', appDir: '' }, { fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(deployBodies.length, 1);
  assert.equal(deployBodies[0].static, true);
});

test('a Vite app is built as before (no static flag), in its app folder', async () => {
  const { fetchImpl, deployBodies } = fakeFetch({
    files: { 'artifacts/site/package.json': pkg({ build: 'vite build' }, { devDependencies: { vite: '^5' } }), 'artifacts/site/vite.config.ts': 'export default { build: { outDir: path.resolve(import.meta.dirname, "dist/public") } }' },
    deployReplies: [{ ok: true, liveUrl: 'https://a' }],
  });
  await deployViaVpsService({ repoFullName: 'o/app', slug: 'a', appDir: 'artifacts/site' }, { fetchImpl });
  assert.equal(deployBodies[0].static, undefined);
});

test('client-n-tex: package.json whose build only runs repo scripts, index.html at the root -> static (no failed dist/ build)', async () => {
  const { fetchImpl, deployBodies } = fakeFetch({
    files: {
      'index.html': '<html>',
      'package.json': pkg({ build: 'node scripts/sync-site-shell.mjs && node scripts/generate-pseo-sitemap.mjs' }),
      'scripts/sync-site-shell.mjs': 'writeFileSync(join(ROOT, "pseo-pages", file), html)',
      'scripts/generate-pseo-sitemap.mjs': 'writeFileSync(join(ROOT, "pseo-sitemap.xml"), xml)',
    },
    deployReplies: [{ ok: true, liveUrl: 'https://n-tex' }],
  });
  const r = await deployViaVpsService({ repoFullName: 'motm-websites/client-n-tex', slug: 'n-tex', appDir: '' }, { fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(deployBodies[0].static, true);
});

test('a site that builds into build/ is not sent to the deploy service; the page gets a plain message naming the folder', async () => {
  const { fetchImpl, deployBodies } = fakeFetch({ files: { 'package.json': pkg({ build: 'react-scripts build' }, { dependencies: { 'react-scripts': '5' } }) }, deployReplies: [] });
  const r = await deployViaVpsService({ repoFullName: 'o/cra', slug: 'cra', appDir: '' }, { fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(deployBodies.length, 0);
  assert.equal(r.status, undefined, 'not retried as busy (409/429)');
  assert.match(r.detail, /puts the finished site in build\/, but our deploy service only publishes sites that build into dist\//);
});

test('the deploy service\'s "no dist/" error is shown in plain words with the folder it looked for', async () => {
  const { fetchImpl } = fakeFetch({ files: { 'web/package.json': pkg({ build: 'node build.mjs' }), 'web/build.mjs': 'out("dist")' }, deployReplies: [{ ok: false, error: 'build did not produce a dist/ directory' }] });
  const r = await deployViaVpsService({ repoFullName: 'o/x', slug: 'x', appDir: 'web' }, { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.detail, /^the site's build ran, but it did not create web\/dist\//);
});

test('GitHub check fails + npm ENOENT package.json -> retried once as static', async () => {
  const { fetchImpl, deployBodies } = fakeFetch({
    repo: 'error',
    deployReplies: [
      { ok: false, error: "npm error code ENOENT\nnpm error path /var/www/sites/a/package.json" },
      { ok: true, liveUrl: 'https://a' },
    ],
  });
  const r = await deployViaVpsService({ repoFullName: 'o/client-a', slug: 'a' }, { fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(deployBodies.length, 2);
  assert.equal(deployBodies[1].static, true);
});

test('other deploy errors are not retried', async () => {
  const { fetchImpl, deployBodies } = fakeFetch({ files: { 'package.json': pkg({ build: 'vite build' }) }, deployReplies: [{ ok: false, error: 'build failed: vite error' }] });
  const r = await deployViaVpsService({ repoFullName: 'o/app', slug: 'a' }, { fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.detail, 'build failed: vite error');
  assert.equal(deployBodies.length, 1);
});

test('isMissingPackageJsonError', () => {
  assert.equal(isMissingPackageJsonError('npm error code ENOENT ... package.json'), true);
  assert.equal(isMissingPackageJsonError('npm error code ENOENT'), false);
});
