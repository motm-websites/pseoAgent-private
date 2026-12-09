import test from 'node:test';
import assert from 'node:assert/strict';
import { detectBuildOutput, unsupportedOutputMessage, missingDistMessage, isMissingDistError } from './buildOutput.js';

const pkg = (build, deps = {}) => ({ scripts: build === undefined ? {} : { build }, devDependencies: deps });
const detect = (args) => {
  const r = detectBuildOutput(args);
  return [r.kind, r.outputDir];
};

test('static: no package.json, no build script, or a build that only runs repo scripts (client-n-tex)', () => {
  assert.deepEqual(detect({ files: ['index.html'] }), ['static', '.']);
  assert.deepEqual(detect({ files: ['index.html', 'package.json'], packageJson: pkg(undefined) }), ['static', '.']);
  assert.deepEqual(
    detect({
      files: ['index.html', 'package.json'],
      packageJson: pkg('node scripts/sync-site-shell.mjs && node scripts/generate-pseo-sitemap.mjs'),
      scripts: { 'scripts/sync-site-shell.mjs': 'writeFileSync(path, html)', 'scripts/generate-pseo-sitemap.mjs': 'writeFileSync(OUTPUT, xml)' },
    }),
    ['static', '.']
  );
});

test('a node-script build is NOT static when it writes dist/, has build tools, has no index.html, or a script can\'t be read', () => {
  const files = ['index.html', 'package.json'];
  assert.deepEqual(detect({ files, packageJson: pkg('node build.mjs'), scripts: { 'build.mjs': 'mkdirSync("dist")' } }), ['build', 'dist']);
  assert.deepEqual(detect({ files, packageJson: pkg('node build.mjs', { esbuild: '1' }), scripts: { 'build.mjs': '' } }), ['build', 'dist']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('node build.mjs'), scripts: { 'build.mjs': '' } }), ['build', 'dist']);
  assert.deepEqual(detect({ files, packageJson: pkg('node build.mjs'), scripts: { 'build.mjs': null } }), ['build', 'dist']);
  assert.deepEqual(detect({ files, packageJson: pkg('tsc && node build.mjs'), scripts: {} }), ['build', 'dist']);
});

test('Vite: dist by default; outDir from the config; the builder sites\' dist/public still counts as dist', () => {
  const p = pkg('vite build', { vite: '5' });
  assert.deepEqual(detect({ files: ['package.json'], packageJson: p }), ['build', 'dist']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: p, configs: { 'vite.config.ts': 'build: { outDir: path.resolve(import.meta.dirname, "dist/public"), emptyOutDir: true }' } }), ['build', 'dist/public']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: p, configs: { 'vite.config.js': "build: { outDir: 'build' }" } }), ['unsupported', 'build']);
  // Unreadable (a variable, a path going up): never blocked on a guess.
  assert.deepEqual(detect({ files: ['package.json'], packageJson: p, configs: { 'vite.config.js': 'build: { outDir: OUT }' } }), ['build', 'dist']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: p, configs: { 'vite.config.js': "build: { outDir: resolve(__dirname, '..', 'dist') }" } }), ['build', 'dist']);
});

test('frameworks that build somewhere other than dist/ are unsupported, with the folder', () => {
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('react-scripts build') }), ['unsupported', 'build']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('BUILD_PATH=dist react-scripts build') }), ['build', 'dist']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('gatsby build') }), ['unsupported', 'public']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('eleventy') }), ['unsupported', '_site']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('vite build', { '@sveltejs/kit': '2' }) }), ['unsupported', 'build']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('parcel build index.html --dist-dir www') }), ['unsupported', 'www']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('vue-cli-service build') }), ['build', 'dist']);
});

test('Next.js: static export -> out/ (or its distDir); otherwise a server app; Astro: dist/ or outDir, server mode unsupported', () => {
  const next = pkg('next build', { next: '15' });
  assert.deepEqual(detect({ files: ['package.json'], packageJson: next, configs: { 'next.config.mjs': "export default { output: 'export' }" } }), ['unsupported', 'out']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: next, configs: { 'next.config.js': "module.exports = { output: 'export', distDir: 'dist' }" } }), ['build', 'dist']);
  const server = detectBuildOutput({ files: ['package.json'], packageJson: next });
  assert.equal(server.kind, 'unsupported');
  assert.equal(server.needsServer, true);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('astro build') }), ['build', 'dist']);
  assert.deepEqual(detect({ files: ['package.json'], packageJson: pkg('astro build'), configs: { 'astro.config.mjs': "export default defineConfig({ output: 'server' })" } }), ['unsupported', 'dist']);
});

test('plain messages name the folder (and the app folder when there is one)', () => {
  const cra = detectBuildOutput({ files: ['package.json'], packageJson: pkg('react-scripts build') });
  assert.equal(
    unsupportedOutputMessage(cra, 'web'),
    "this site's build (Create React App) puts the finished site in web/build/, but our deploy service only publishes sites that build into web/dist/. The page is saved in GitHub. Ask a developer to set the build output to dist/, or connect a deployment target (VPS, Vercel or WordPress) for this site."
  );
  const next = detectBuildOutput({ files: ['package.json'], packageJson: pkg('next build', { next: '15' }) });
  assert.match(unsupportedOutputMessage(next), /^this site is a Next\.js app that needs a running server, and our deploy service can only publish static sites built into dist\//);
  assert.match(missingDistMessage(''), /did not create dist\/ \(at the repo root\)/);
  assert.match(missingDistMessage('apps/site/'), /did not create apps\/site\/dist\//);
  assert.equal(isMissingDistError('build did not produce a dist/ directory'), true);
  assert.equal(isMissingDistError('vite error'), false);
});
