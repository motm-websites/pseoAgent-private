// Where a repo's built site ends up, decided from the repo itself (package.json
// scripts and dependencies, and the framework config) before the VPS deploy
// service is asked to deploy it. That service can only do two things:
//   - build the app (install + `<pm> run build`) and serve <appDir>/dist
//   - serve <appDir> exactly as committed (`static: true`, needs index.html)
// So this tells deployViaVpsService() (deploy.js) which one fits, or that the
// site builds somewhere the service can't serve (build/, out/, .next, ...), in
// which case the page gets a plain message instead of a failed build.
//
// Conservative on purpose: anything it can't be sure of keeps the old path
// (build, expect dist/), and the deploy service's own result decides.
//
// -> { kind: 'static' | 'build' | 'unsupported', outputDir, tool, reason, needsServer? }

const KNOWN_BUILDER_DEPS = ['vite', 'next', 'astro', 'react-scripts', '@craco/craco', 'gatsby', '@11ty/eleventy', '@sveltejs/kit', '@vue/cli-service', 'parcel', '@angular/cli', 'webpack', 'rollup', 'esbuild', 'typescript', 'tailwindcss'];

// Config files read when present at the app root.
export const CONFIG_FILES = [
  'vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts',
  'next.config.js', 'next.config.mjs', 'next.config.ts',
  'astro.config.mjs', 'astro.config.ts', 'astro.config.js',
  'svelte.config.js',
];

const isDist = (dir) => /^\.?\/?dist(\/|$)/.test(dir);
const clean = (dir) => dir.replace(/^\.\//, '').replace(/\/+$/, '');

// The output folder a config sets: `<key>: 'build'`, or a call such as
// path.resolve(import.meta.dirname, "dist/public") (its string arguments,
// joined). { set: false } when the key isn't there (the tool's default
// applies); value null when it is set to something we can't read (a variable,
// a path going up with '..'): then we don't guess.
function configValue(text, key) {
  if (!text) return { set: false, value: null };
  const m = new RegExp(`\\b${key}\\s*:\\s*([^\\n]+)`).exec(text);
  if (!m) return { set: false, value: null };
  const expr = m[1].trim();
  const plain = /^['"`]([^'"`]+)['"`]/.exec(expr);
  if (plain) return { set: true, value: clean(plain[1]) };
  const call = /^[\w.]+\(([^)]*)\)/.exec(expr);
  const literals = call ? [...call[1].matchAll(/['"`]([^'"`]+)['"`]/g)].map((x) => x[1]) : [];
  if (literals.length && !literals.some((l) => l.startsWith('..') || l.startsWith('/'))) return { set: true, value: clean(literals.join('/')) };
  return { set: true, value: null };
}

const firstConfig = (configs, prefix) => Object.entries(configs || {}).find(([name]) => name.startsWith(prefix))?.[1] || null;

function result(kind, outputDir, tool, reason, extra = {}) {
  return { kind, outputDir, tool, reason, ...extra };
}

// For a known tool and its output folder: dist/... builds as today; anything
// else can't be served by the deploy service.
function forOutput(tool, outputDir, why) {
  if (outputDir === null) return result('build', 'dist', tool, `${tool} build with an output folder we can't read: building as before (expects dist/)`);
  return isDist(outputDir) ? result('build', outputDir, tool, `${tool} builds into ${outputDir}/`) : result('unsupported', outputDir, tool, why || `${tool} builds into ${outputDir}/`);
}

// files: names at the app root; packageJson: parsed or null; configs: { name: text };
// scripts: { path: text } of `node <file>` build steps (see inspectBuildOutput).
export function detectBuildOutput({ files = [], packageJson = null, configs = {}, scripts = {} } = {}) {
  const has = (name) => files.includes(name);
  if (!packageJson) return result('static', '.', null, 'no package.json: a plain static site, served as committed');
  const build = typeof packageJson.scripts?.build === 'string' ? packageJson.scripts.build.trim() : '';
  if (!build) return result('static', '.', null, 'package.json has no build script: served as committed');
  const deps = { ...(packageJson.dependencies || {}), ...(packageJson.devDependencies || {}) };

  if (/\bnext\s+build\b/.test(build) || ('next' in deps && /\bnext\b/.test(build))) {
    const config = firstConfig(configs, 'next.config');
    if (config && /\boutput\s*:\s*['"]export['"]/.test(config)) {
      const distDir = configValue(config, 'distDir');
      return forOutput('Next.js', distDir.set ? distDir.value : 'out');
    }
    return result('unsupported', '.next', 'Next.js', 'Next.js app that needs a running server (.next/), not a static folder', { needsServer: true });
  }
  if (/\bastro\s+build\b/.test(build)) {
    const config = firstConfig(configs, 'astro.config');
    if (config && /\boutput\s*:\s*['"](server|hybrid)['"]/.test(config)) return result('unsupported', 'dist', 'Astro', 'Astro site in server mode, which needs a running server', { needsServer: true });
    const outDir = configValue(config, 'outDir');
    return forOutput('Astro', outDir.set ? outDir.value : 'dist');
  }
  if (/\b(react-scripts|craco)\s+build\b/.test(build)) {
    const buildPath = /\bBUILD_PATH=(\S+)/.exec(build)?.[1];
    return forOutput('Create React App', buildPath ? clean(buildPath) : 'build');
  }
  if (/\bgatsby\s+build\b/.test(build)) return forOutput('Gatsby', 'public');
  if (/\beleventy\b/.test(build) || '@11ty/eleventy' in deps) {
    const out = /--output[= ](\S+)/.exec(build)?.[1];
    return forOutput('Eleventy', out ? clean(out) : '_site');
  }
  if (/\bhugo\b/.test(build)) return forOutput('Hugo', 'public');
  if (/\bng\s+build\b/.test(build)) return result('unsupported', 'dist/<project>/browser', 'Angular', 'Angular builds into dist/<project>/browser, not dist/ itself');
  if ('@sveltejs/kit' in deps && /\bvite\s+build\b/.test(build)) {
    const config = firstConfig(configs, 'svelte.config');
    const pages = config && /\bpages\s*:\s*['"]([^'"]+)['"]/.exec(config)?.[1];
    return forOutput('SvelteKit', pages ? clean(pages) : 'build');
  }
  if (/\bvite\b/.test(build)) {
    const outDir = configValue(firstConfig(configs, 'vite.config'), 'outDir');
    return forOutput('Vite', outDir.set ? outDir.value : 'dist');
  }
  if (/vue-cli-service\s+build/.test(build)) return forOutput('Vue CLI', 'dist');
  if (/\bparcel\s+build\b/.test(build)) {
    const out = /--dist-dir[= ](\S+)/.exec(build)?.[1];
    return forOutput('Parcel', out ? clean(out) : 'dist');
  }

  // No known site builder. A build that only runs repo scripts (`node x.mjs`)
  // on a site with index.html at its root, no build dependencies and no
  // script writing to dist/, is a maintenance step (e.g. client-n-tex's
  // sitemap + header/footer sync, which also runs in the repo's own GitHub
  // Action): the committed files ARE the site.
  const steps = build.split(/&&|;/).map((s) => s.trim()).filter(Boolean);
  const onlyNodeScripts = steps.length > 0 && steps.every((s) => /^node\s+\S+\.(m?js|cjs)$/.test(s));
  const builderDeps = KNOWN_BUILDER_DEPS.filter((d) => d in deps);
  const scriptWritesDist = Object.values(scripts).some((text) => typeof text !== 'string' || /['"`/]dist['"`/]/.test(text));
  if (has('index.html') && onlyNodeScripts && !builderDeps.length && !scriptWritesDist) {
    return result('static', '.', null, `the build script only runs repo scripts (${steps.join(' && ')}) and index.html is at the root: served as committed`);
  }
  return result('build', 'dist', null, 'build script with no known site builder: building as before (expects dist/)');
}

// The plain message for a site the deploy service can't serve. `where` is the
// app folder in the repo ('' = repo root).
export function unsupportedOutputMessage(plan, appDir = '') {
  const at = (dir) => `${appDir ? `${appDir.replace(/\/+$/, '')}/` : ''}${dir}/`;
  const what = plan.needsServer
    ? `this site is a ${plan.tool} app that needs a running server, and our deploy service can only publish static sites built into ${at('dist')}`
    : `this site's build (${plan.tool}) puts the finished site in ${at(plan.outputDir)}, but our deploy service only publishes sites that build into ${at('dist')}`;
  return `${what}. The page is saved in GitHub. Ask a developer to set the build output to dist/, or connect a deployment target (VPS, Vercel or WordPress) for this site.`;
}

// The deploy service's own "no dist/" failure, in plain words with the folder.
export function isMissingDistError(detail) {
  return typeof detail === 'string' && /did not produce a dist\/ directory/i.test(detail);
}

export function missingDistMessage(appDir = '') {
  const where = appDir ? `${appDir.replace(/\/+$/, '')}/dist/` : 'dist/ (at the repo root)';
  return `the site's build ran, but it did not create ${where}, which is the folder our deploy service publishes. Ask a developer where this site's build puts its output, or set it to dist/.`;
}

// Reads what detectBuildOutput() needs from GitHub. null when it can't tell
// (no token, network, the folder doesn't exist): the caller keeps the old path.
export async function inspectBuildOutput(repoFullName, appDir, { fetchImpl = fetch, token = process.env.GITHUB_TOKEN, ref = 'main' } = {}) {
  if (!repoFullName || !token) return null;
  const dir = (appDir || '').replace(/^\/+|\/+$/g, '');
  const api = (p, raw = false) =>
    fetchImpl(`https://api.github.com/repos/${repoFullName}/contents/${p}?ref=${encodeURIComponent(ref)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', 'User-Agent': 'pseo-agent' },
    });
  const path = (name) => (dir ? `${dir}/${name}` : name);
  try {
    const listing = await api(dir);
    if (!listing.ok) return null;
    const entries = await listing.json();
    if (!Array.isArray(entries)) return null;
    const files = entries.filter((e) => e.type === 'file').map((e) => e.name);
    const read = async (name) => {
      const res = await api(path(name), true);
      if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
      return res.text();
    };
    if (!files.includes('package.json')) return detectBuildOutput({ files });
    const packageJson = JSON.parse(await read('package.json'));
    const configs = {};
    for (const name of CONFIG_FILES.filter((n) => files.includes(n))) configs[name] = await read(name);
    // The repo scripts a `node <file>` build runs, to see if any writes dist/.
    const scripts = {};
    const build = String(packageJson.scripts?.build || '');
    for (const m of build.matchAll(/\bnode\s+(\S+\.(?:m?js|cjs))\b/g)) scripts[m[1]] = await read(m[1].replace(/^\.\//, '')).catch(() => null);
    return detectBuildOutput({ files, packageJson, configs, scripts });
  } catch (err) {
    console.warn(`[deploy] could not inspect ${repoFullName}${dir ? `/${dir}` : ''} for its build output: ${err.message}`);
    return null;
  }
}
