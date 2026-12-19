import { decryptCredential } from '../../lib/credentialsCrypto.js';
import { runExclusiveForProject } from '../../lib/githubSync.js';
import { commitFilesToRepo, fetchFileText, githubFetch, injectPostIntoPostsArray, insertPageImport, insertOrReplaceRoute, removePageArtifacts } from '../publishPage.js';
import { renderStaticHtmlPage, slugifyForFile } from '../staticPageRenderer.js';
import { readRepoBlogStructure, detectWebsiteTechnology, detectRepoChrome } from '../readSite.js';
import { detectHostingProvider } from '../hostingDetection.js';
import { selectDeploymentAdapter } from '../deploymentAdapterSelection.js';
import { renderPageTsx } from '../renderPage.js';
import { deriveExpectedLiveUrl } from '../liveCheck.js';
import { shellCssFiles } from '../siteShell.js';
import { publishToNextjsTarget } from './nextjsPublisher.js';

const GITHUB_API = 'https://api.github.com';
const PSEO_DIR = 'pseo-pages';
const MANIFEST_PATH = `${PSEO_DIR}/index.json`;

// Destination of the automatic static fallback — unchanged from before the
// optional output folder existed: the public path is the repo path, .html
// included, and no explicit `url` is returned.
export const DEFAULT_STATIC_OUTPUT = {
  explicit: false,
  repoDir: PSEO_DIR,
  manifestPath: MANIFEST_PATH,
  fileFor: (slug) => `${PSEO_DIR}/${slug}.html`,
  publicPathFor: (slug) => `/${PSEO_DIR}/${slug}.html`,
};

// generation_status values that mean a commit to the repo actually happened.
const COMMITTED_GENERATION_STATUSES = new Set(['live', 'committed', 'verifying', 'verification_failed']);

const MAX_FOLDER_LENGTH = 200;
const MAX_FOLDER_SEGMENTS = 10;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

// Validates the user-typed, repository-relative PSEO output folder
// (config.pseoOutputFolder). Returns { ok: true, value } with value null
// when unset (missing/null/empty/whitespace), the normalized folder
// otherwise, or { ok: false, error }.
export function validatePseoOutputFolder(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'PSEO output folder must be text' };
  if (/[\x00-\x1F\x7F]/.test(raw)) return { ok: false, error: 'PSEO output folder contains control characters' };

  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (/^(\\\\|\/\/)/.test(trimmed)) return { ok: false, error: 'PSEO output folder must be a folder inside the repository, not a network (UNC) path' };
  if (/^[A-Za-z]:/.test(trimmed)) return { ok: false, error: 'PSEO output folder must be a folder inside the repository, not a Windows drive path' };

  let folder = trimmed.replace(/\\/g, '/');
  if (folder.startsWith('/')) {
    return { ok: false, error: 'PSEO output folder must be relative to the repository root (remove the leading "/", e.g. "pseo-pages")' };
  }
  folder = folder.replace(/\/{2,}/g, '/');
  while (folder.startsWith('./')) folder = folder.slice(2);
  folder = folder.replace(/\/+$/, '');
  if (!folder || folder === '.') return { ok: true, value: null };

  if (folder.length > MAX_FOLDER_LENGTH) return { ok: false, error: `PSEO output folder is too long (max ${MAX_FOLDER_LENGTH} characters)` };
  const segments = folder.split('/');
  if (segments.length > MAX_FOLDER_SEGMENTS) return { ok: false, error: `PSEO output folder is nested too deeply (max ${MAX_FOLDER_SEGMENTS} levels)` };
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return { ok: false, error: 'PSEO output folder may not contain "." or ".." path segments' };
    if (segment.toLowerCase().startsWith('.git')) return { ok: false, error: `PSEO output folder may not use "${segment}" — .git/.github are reserved` };
    if (segment.includes('@')) return { ok: false, error: `PSEO output folder "${trimmed}" looks like an email address, probably filled in by your browser. Clear the PSEO Output Folder field (it is optional) and try again` };
    if (!SEGMENT_RE.test(segment)) return { ok: false, error: `PSEO output folder segment "${segment}" may only contain letters, numbers, ".", "_" and "-"` };
    if (segment.endsWith('.') || segment.toLowerCase().endsWith('.lock')) return { ok: false, error: `PSEO output folder segment "${segment}" is not a valid folder name` };
  }
  return { ok: true, value: folder };
}

// null when the GitHub target has no explicit output folder (the existing
// automatic destination logic applies); otherwise the folder's destination.
// Throws on an invalid stored value — an explicit folder must never silently
// fall back to automatic routing.
export function resolvePseoOutputFolder(config) {
  const result = validatePseoOutputFolder(config?.pseoOutputFolder);
  if (!result.ok) throw new Error(`[github-target] invalid pseoOutputFolder "${config.pseoOutputFolder}": ${result.error}`);
  if (!result.value) return null;
  const folder = result.value;
  return {
    explicit: true,
    repoDir: folder,
    manifestPath: `${folder}/index.json`,
    fileFor: (slug) => `${folder}/${slug}.html`,
    // The folder is repository storage only — it never appears in the public
    // URL, which is the site's extensionless root route (e.g. motsb2b's
    // deploy copies pseo-pages/<slug>.html to /<slug>).
    publicPathFor: (slug) => `/${slug}`,
  };
}

// Per-request headers built from a user-supplied token — deliberately NOT
// this app's own central githubHeaders()/GITHUB_TOKEN (server/lib/
// githubSync.js), since this is publishing into an ARBITRARY external repo
// the connected user owns, not one of this app's own client-<slug> repos.
function targetHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'landing-page-builder-pseo',
  };
}

// Read-only check — confirms the repo exists, is reachable with this token,
// and the token has WRITE (push) access, without creating anything or
// committing anything (CLAUDE.md §16 item 3). GitHub's own /repos/{owner}/
// {repo} response includes a `permissions` object (push/pull/admin) for any
// token that can see the repo at all, which is exactly the signal needed
// here — no extra API call required.
export async function verifyGithubTarget({ owner, repo, token, pseoOutputFolder }) {
  if (!owner || !repo) return { ok: false, error: 'Repository owner and name are required' };
  if (!token) return { ok: false, error: 'A GitHub personal access token is required' };

  // SCRUM-146: the GitHub credentials are checked BEFORE the optional output
  // folder, so a bad token or repo always reports as a GitHub problem. The
  // folder field sits right above the token's password field, which is where
  // browsers drop a saved login email; checking it first used to bury
  // "invalid token" under an unrelated folder error.
  let res;
  try {
    res = await githubFetch(`${GITHUB_API}/repos/${owner}/${repo}`, { headers: targetHeaders(token) });
  } catch (err) {
    return { ok: false, error: `Could not reach GitHub: ${err.message}` };
  }

  if (res.status === 401) return { ok: false, error: 'GitHub rejected this token — it may be invalid, expired, or revoked' };
  if (res.status === 404) return { ok: false, error: `Repository "${owner}/${repo}" was not found, or this token does not have access to it` };
  if (!res.ok) return { ok: false, error: `GitHub API error: HTTP ${res.status}` };

  const data = await res.json();
  if (!data?.permissions?.push) {
    return { ok: false, error: 'This token does not have write (push) access to this repository — a "Contents: Read and write" permission is required' };
  }

  const folderCheck = validatePseoOutputFolder(pseoOutputFolder);
  if (!folderCheck.ok) return { ok: false, error: folderCheck.error };

  return { ok: true, defaultBranch: data.default_branch || 'main', fullName: data.full_name, private: Boolean(data.private) };
}

// Actually commits a generated page into the connected repo — the ONLY
// operation here that spends a real write. Reuses commitFilesToRepo()/
// fetchFileText() (server/pseo/publishPage.js) — the SAME GitHub Git Data
// API sequence this app's own internal PSEO publishing already uses,
// parameterized with this target's own owner/repo/branch/token instead of
// duplicating that logic (CLAUDE.md §16 item 4/6: "reuse... do not create a
// second unrelated GitHub implementation").
//
// Deliberately writes into a dedicated `pseo-pages/` directory rather than
// guessing at the target repo's own framework/routing conventions (Next.js,
// Jekyll, Hugo, a hand-rolled static site — completely unknown for an
// arbitrary external repo, unlike this app's own generated sites where
// readSite.js can actually detect that structure). This satisfies "preserve
// existing repository structure" / "do not overwrite unrelated files" /
// "create/update only the generated PSEO page and any required routing/
// index metadata" the safest way possible for a repo of unknown shape: every
// file this ever touches lives under pseo-pages/, so it can never collide
// with or corrupt anything the user's own site already has. `pseo-pages/
// index.json` is the "routing/index metadata" — a manifest of every page
// published this way, so a user (or their own site's build) can discover
// them without this codebase needing to understand their router.
// Injects the page into the TARGET repo's own real site routing/posts
// listing, reusing the exact same primitives publishPage.js's internal
// blogStructure path already uses for LPB-generated projects
// (injectPostIntoPostsArray/insertPageImport/insertOrReplaceRoute), just
// pointed at the connected external repo with that repo's OWN token instead
// of this app's central GITHUB_TOKEN. Built specifically because the
// standalone `pseo-pages/*.html` fallback below was confirmed, against a
// real connected repo, to never actually be reachable: a client-side-routed
// SPA host serves the identical index.html shell for every unmatched path,
// so a loose committed .html file sits in the repo but is never served —
// its live-check (server/pseo/liveCheck.js) correctly times out to
// `committed` forever rather than falsely reporting `live`.
//
// Returns `null` (not an error) when the target repo's structure can't be
// confidently detected — the caller falls back to the static-file approach
// in that case, same "degrade to the safe path, never guess" convention as
// every other best-effort detection step in this codebase. Throws (instead
// of returning null) for a failure partway through an ATTEMPTED smart
// publish (a detected structure that still can't actually be committed) —
// the caller catches that too and falls back the same way, logging why.
async function tryPublishIntoSiteRouting({ owner, repo, branch, headers, project, entry, content, blueprint }) {
  const LOG = '[pseo:publish:github-target:routing]';

  const structure = await readRepoBlogStructure({ owner, repoName: repo, ref: branch, headers, logId: `${owner}/${repo}` });
  if (!structure.blogStructure?.detected || !structure.routingFile) {
    console.log(`${LOG} no usable blog/routing structure detected for ${owner}/${repo} — falling back to the standalone pseo-pages/ file`);
    return null;
  }

  // siteProfile enriched with the SAME header/footer/layout/theme-token
  // detection this app's own internal LPB projects already get
  // (detectRepoChrome(), readSite.js) — reused, not a second
  // implementation ("site-aware PSEO rendering" pass). readRepoBlogStructure()
  // (above) already computed relPaths/routerText/routingFileRel for its own
  // blogStructure detection and now returns them too, specifically so this
  // never needs a second GitHub tree fetch. `deps` is deliberately omitted
  // (defaults to {} inside detectRepoChrome()) — this repo's package.json
  // isn't otherwise needed here, so stylingApproach's narrower
  // styled-components/emotion detection is skipped for this path (Tailwind
  // and CSS-custom-property theme-token detection are both unaffected by
  // this, since neither depends on `deps`); a small, deliberate, documented
  // trade-off rather than adding a fetch nothing else here needs.
  const chrome = await detectRepoChrome({
    org: owner,
    repoName: repo,
    ref: branch,
    headers,
    appDir: structure.appDir,
    relPaths: structure.relPaths,
    routerText: structure.routerText,
    routingFileRel: structure.routingFileRel,
  });
  if (chrome.headerComponentPath || chrome.footerComponentPath || chrome.layoutComponentPath) {
    console.log(
      `${LOG} detected site chrome — header=${chrome.headerComponentPath || 'none'} footer=${chrome.footerComponentPath || 'none'} layout=${chrome.layoutComponentPath || 'none'} chromeComposition=${chrome.chromeComposition}`
    );
  } else {
    console.log(`${LOG} no header/footer/layout component detected for ${owner}/${repo} — generated page will render without site chrome`);
  }

  const rendered = renderPageTsx({
    content,
    blueprint,
    siteProfile: {
      appDir: structure.appDir,
      existingPages: [],
      headerComponentPath: chrome.headerComponentPath,
      headerExport: chrome.headerExport,
      footerComponentPath: chrome.footerComponentPath,
      footerExport: chrome.footerExport,
      layoutComponentPath: chrome.layoutComponentPath,
      layoutExport: chrome.layoutExport,
      chromeComposition: chrome.chromeComposition,
      themeTokens: chrome.themeTokens,
      // Normalized design profile (CLAUDE.md's UI/design extraction pass) —
      // threaded through so renderPageTsx() can use it; falls through to
      // renderPage.js's own existing hardcoded fallbacks when absent/empty,
      // same as every other siteProfile field here.
      designProfile: chrome.designProfile,
    },
    entry,
    slug: entry?.keyword,
    companyName: project?.company_name,
  });

  const { blogStructure } = structure;
  const slugValue = (rendered.routePath || '').replace(/^\//, '') || entry?.keyword || '';

  // Same override-route-path fallback chain as publishPage.js's own
  // internal blogStructure path (CLAUDE.md §14): a confirmed per-post
  // <Route> pattern wins, then the listing's own route + slug, then just
  // the plain slug-only route renderPageTsx() already computed.
  let routePath;
  if (blogStructure.postRoutePattern) {
    routePath = blogStructure.postRoutePattern.replace(/:[A-Za-z0-9_]+/, slugValue);
  } else if (blogStructure.listingRoute) {
    routePath = `${blogStructure.listingRoute.replace(/\/$/, '')}/${slugValue}`;
  } else {
    routePath = rendered.routePath;
  }

  console.log(`${LOG} injecting — repo=${owner}/${repo} branch=${branch} routePath=${routePath} file=${rendered.filePath}`);

  const updatedListingText = await injectPostIntoPostsArray({
    org: owner,
    repoName: repo,
    ref: branch,
    blogStructure,
    entry,
    content,
    slugValue,
    headers,
  });

  const currentAppTsx = await fetchFileText(owner, repo, branch, structure.routingFile, headers);
  if (!currentAppTsx) throw new Error(`[routing] could not fetch routing file ${structure.routingFile}`);

  let updatedAppTsx = insertPageImport(currentAppTsx, rendered.componentName);
  updatedAppTsx = insertOrReplaceRoute(updatedAppTsx, {
    routePath,
    componentName: rendered.componentName,
    beforePath: blogStructure.postRoutePattern || undefined,
  });

  const arrayFilePath = blogStructure.postsArrayFilePath || blogStructure.listingPagePath;
  const files = [
    { path: rendered.filePath, content: rendered.tsxSource },
    { path: structure.routingFile, content: updatedAppTsx },
  ];
  if (arrayFilePath && arrayFilePath !== rendered.filePath && arrayFilePath !== structure.routingFile) {
    files.push({ path: arrayFilePath, content: updatedListingText });
  }
  const commitMessage = `pseo: publish "${entry?.keyword || slugValue}"`;

  let commitSha;
  try {
    // Same per-(external)project lock namespace as the static-file path
    // below — the two must never be able to race each other either.
    commitSha = await runExclusiveForProject(`external-target:${owner}/${repo}`, () =>
      commitFilesToRepo(owner, repo, branch, files, commitMessage, headers)
    );
  } catch (err) {
    throw new Error(`[commit] ${err.message}`);
  }
  console.log(`${LOG} commit pushed — sha=${commitSha}`);

  let verifyRes;
  try {
    verifyRes = await githubFetch(`${GITHUB_API}/repos/${owner}/${repo}/commits/${commitSha}`, { headers });
  } catch (err) {
    throw new Error(`[verify commit] could not reach GitHub to confirm the commit: ${err.message}`);
  }
  if (!verifyRes.ok) {
    throw new Error(`[verify commit] commit ${commitSha} could not be confirmed on GitHub: HTTP ${verifyRes.status}`);
  }
  console.log(`${LOG} commit verified on GitHub — sha=${commitSha}`);

  return {
    ok: true,
    committed: true,
    live: false,
    liveUrl: null,
    commitSha,
    filePath: routePath.startsWith('/') ? routePath : `/${routePath}`,
    repo: `${owner}/${repo}`,
    message:
      "Committed to GitHub and registered as a real route in the site's own routing/posts listing. If this repository is connected to a CI/CD host (Vercel, Netlify, GitHub Pages, etc.), it may deploy automatically — deployment itself was not verified by this app.",
  };
}

export async function publishToGithubTarget({ target, project, entry, content, blueprint, siteProfile }) {
  const LOG = '[pseo:publish:github-target]';
  const { owner, repo, branch: configBranch } = target.config || {};
  const branch = configBranch || 'main';
  if (!owner || !repo) throw new Error('[github-target] publish target is missing owner/repo configuration');

  const explicitOutput = resolvePseoOutputFolder(target.config);

  const token = decryptCredential(target.encrypted_credentials);
  const headers = targetHeaders(token);

  // Stage 1 of the deployment-adapter architecture (website technology
  // detection) — wired in now, purely observationally: logged, never used
  // to change anything about the publish path below. Hosting detection
  // (Stage 2) and adapter selection (Stage 3) don't exist yet, so there is
  // deliberately nothing downstream that reads this result today. Wrapped
  // in its own try/catch — a detection failure must never block a real
  // publish, same "an optional signal can fail without failing the whole
  // operation" convention as every other best-effort step in this pipeline.
  // `techResult`/`hostingResult` are captured in this outer scope (rather
  // than staying local to their own try blocks, as before) specifically so
  // the adapter-selection block below can use both — the one small
  // structural change this final stage needed here.
  let techResult = null;
  let hostingResult = null;

  try {
    techResult = await detectWebsiteTechnology({ owner, repoName: repo, ref: branch, headers, logId: `${owner}/${repo}` });
    console.log(`${LOG} website technology — technology=${techResult.technology} confidence=${techResult.confidence} (${techResult.reason})`);
  } catch (err) {
    console.warn(`${LOG} website technology detection failed (non-fatal, publish continues) — ${err.message}`);
  }

  // Stage 2 of the deployment-adapter architecture (hosting provider
  // detection) — same observational-only integration as Stage 1 immediately
  // above: logged, never used to change anything about the publish path
  // below. `liveUrl` is the project's real public URL, independent of the
  // connected GitHub repo itself — an external PSEO project's own website
  // (project.source_url), falling back to an LPB-generated project's own
  // live_url. Wrapped in its own try/catch — a detection failure must never
  // block a real publish, same convention as Stage 1's own call above.
  try {
    const liveUrl = project?.source_url || project?.live_url || null;
    hostingResult = await detectHostingProvider({ owner, repoName: repo, ref: branch, headers, liveUrl, logId: `${owner}/${repo}` });
    console.log(`${LOG} hosting provider — provider=${hostingResult.provider} confidence=${hostingResult.confidence} (${hostingResult.reason})`);
  } catch (err) {
    console.warn(`${LOG} hosting provider detection failed (non-fatal, publish continues) — ${err.message}`);
  }

  // Adapter selection ("Final Stage: Deployment Integration") — same
  // observational-only integration as Stages 1/2 above: logged, never used
  // to change anything about THIS commit path below. This is deliberate —
  // this function always commits via GitHub's own API regardless of what
  // gets selected here; the selection result only matters for a project
  // whose CONNECTED target is itself vercel/vps/wordpress (dispatched
  // through publishTargets.js's registry, never through this file at all).
  // Logging it here anyway satisfies "log the selected adapter and
  // confidence clearly" for every GitHub-sourced publish, whether or not a
  // deployment adapter ever ends up being used for it.
  try {
    const selection = selectDeploymentAdapter({ technology: techResult, hosting: hostingResult });
    console.log(`${LOG} adapter selection — method=${selection.method || 'none'} confidence=${selection.confidence || 'n/a'} (${selection.reason})`);
  } catch (err) {
    console.warn(`${LOG} adapter selection failed (non-fatal, publish continues) — ${err.message}`);
  }

  // An explicit, user-typed output folder is the authoritative destination:
  // smart routing and the Next.js hand-off below are never consulted for it.
  if (explicitOutput) {
    console.log(`${LOG} explicit pseoOutputFolder "${explicitOutput.repoDir}" — skipping automatic destination selection`);
    return publishStaticToFolder({ owner, repo, branch, headers, project, entry, content, siteProfile, output: explicitOutput, urlPattern: staticUrlPattern(target), LOG });
  }

  try {
    const smartResult = await tryPublishIntoSiteRouting({ owner, repo, branch, headers, project, entry, content, blueprint });
    if (smartResult) return smartResult;
  } catch (err) {
    console.warn(`${LOG} smart routing-aware publish failed for ${owner}/${repo}, falling back to standalone pseo-pages/ file — ${err.message}`);
  }

  // A confirmed Next.js repo can't serve the pseo-pages/<slug>.html static
  // fallback below (it's neither a compiled route nor a public/ asset — the
  // commit would succeed and the page would 404 forever). Publish it as a
  // native Next.js route file instead (nextjsPublisher.js) — same repo,
  // branch and token, so a project connected as plain 'github' needs no
  // reconnect. `techResult` null (detection failed) is never treated as Next.js.
  if (techResult?.technology === 'nextjs') {
    console.log(`${LOG} ${owner}/${repo} is a Next.js app (${techResult.matchedPath}) — publishing as a native Next.js route`);
    const nextResult = await publishToNextjsTarget({ target, project, entry, content, siteProfile });
    if (!nextResult.ok) throw new Error(`[nextjs] ${nextResult.message}`);
    return nextResult;
  }

  return publishStaticToFolder({ owner, repo, branch, headers, project, entry, content, siteProfile, output: DEFAULT_STATIC_OUTPUT, urlPattern: staticUrlPattern(target), LOG });
}

// The connection's checked URL pattern for STATIC page files (urlProbe.js); a
// Next.js route pattern (/pseo/{slug}) describes routes, not these files.
function staticUrlPattern(target) {
  return target?.config?.urlCheck?.kind === 'nextjs-route' ? null : target?.config?.urlPattern || null;
}

// One static page, rendered the way publishStaticToFolder() publishes it:
// { fileSlug, filePath, html, title, keyword, publicPath, url }.
// Canonical URL: same slug renderStaticHtmlPage() uses (slugifyForFile()) and
// the same host+path the live check uses (deriveExpectedLiveUrl()), so the tag
// never drifts from the URL the page is verified at. Stored site shell CSS is
// linked from <folder>/_shell/ (committed with the page); a set output folder
// is copied to the site in a site-specific way, so there it's inlined.
// `urlPattern` (the connection's checked public URL, urlProbe.js) wins over
// the folder-based guess for the page URL, canonical tag and live check.
export function renderStaticPageFile({ project, entry, content, siteProfile, output, urlPattern = null }) {
  const preTitle = content?.meta?.title || entry?.keyword || 'Untitled Page';
  const preSlug = slugifyForFile(entry?.keyword || preTitle);
  const canonicalUrl = urlPattern ? urlPattern.replace('{slug}', preSlug) : deriveExpectedLiveUrl(project?.source_url, output.publicPathFor(preSlug));
  const shell = siteProfile?.siteShell || null;
  const shellCssHref = shell && !output.explicit ? (name) => `/${output.repoDir}/_shell/${name}` : null;
  const { html, fileSlug, title } = renderStaticHtmlPage({ content, entry, companyName: project?.company_name, siteProfile, canonicalUrl, shellCssHref });
  const url = urlPattern ? urlPattern.replace('{slug}', fileSlug) : output.explicit ? deriveExpectedLiveUrl(project?.source_url, output.publicPathFor(fileSlug)) : null;
  const publicPath = url ? new URL(url).pathname : output.publicPathFor(fileSlug);
  return { fileSlug, filePath: output.fileFor(fileSlug), html, title, keyword: entry?.keyword || null, publicPath, url };
}

// The files for one commit of static pages, as commitFilesToRepo()'s function
// form: the manifest is read at the head being committed on (every retry
// re-reads it), so a page published meanwhile is never dropped from it.
// Re-publishing a page replaces its manifest row instead of duplicating it.
export function staticCommitFiles({ owner, repo, headers, output, pages, siteProfile }) {
  const shell = siteProfile?.siteShell || null;
  const shellFiles = shell && !output.explicit ? shellCssFiles(shell, output.repoDir).map(({ path, content }) => ({ path, content })) : [];
  return async ({ headSha }) => {
    let manifest = [];
    try {
      manifest = JSON.parse(await fetchFileText(owner, repo, headSha, output.manifestPath, headers));
      if (!Array.isArray(manifest)) manifest = [];
    } catch {
      manifest = []; // no manifest yet, or unreadable: this file is owned by this pipeline
    }
    const nowIso = new Date().toISOString();
    const slugs = new Set(pages.map((p) => p.fileSlug));
    const rows = pages.map((p) => ({ slug: p.fileSlug, path: p.publicPath, title: p.title, keyword: p.keyword, publishedAt: nowIso }));
    manifest = [...rows, ...manifest.filter((m) => !slugs.has(m.slug))];
    return [...pages.map((p) => ({ path: p.filePath, content: p.html })), { path: output.manifestPath, content: JSON.stringify(manifest, null, 2) }, ...shellFiles];
  };
}

// Re-publishes many static pages to one repo in a few commits (groups of
// `groupSize`) instead of one commit per page: used by the site-shell
// re-render. Same files, paths and manifest as publishStaticToFolder().
// Returns one result per item: { entryId, ok, commitSha, filePath, url, error }.
export const STATIC_BATCH_SIZE = 25;
export async function publishStaticBatchToGithub({ target, project, items, siteProfile, groupSize = STATIC_BATCH_SIZE, deps = {} }) {
  const LOG = '[pseo:publish:github-target:batch]';
  const { owner, repo, branch: configBranch } = target.config || {};
  const branch = configBranch || 'main';
  if (!owner || !repo) throw new Error('[github-target] publish target is missing owner/repo configuration');
  const headers = targetHeaders(decryptCredential(target.encrypted_credentials));
  const output = resolvePseoOutputFolder(target.config) || DEFAULT_STATIC_OUTPUT;
  const commit = deps.commitFilesToRepo || commitFilesToRepo;

  const results = [];
  for (let i = 0; i < items.length; i += groupSize) {
    const group = items.slice(i, i + groupSize).map((item) => ({ item, page: renderStaticPageFile({ project, entry: item.entry, content: item.content, siteProfile, output, urlPattern: staticUrlPattern(target) }) }));
    const message = `pseo: re-publish ${group.length} page(s)`;
    try {
      const commitSha = await commit(owner, repo, branch, staticCommitFiles({ owner, repo, headers, output, pages: group.map((g) => g.page), siteProfile }), message, headers);
      console.log(`${LOG} ${owner}/${repo}@${branch}: ${group.length} page(s) in commit ${commitSha.slice(0, 7)}`);
      for (const { item, page } of group) results.push({ entryId: item.entry.id, ok: true, commitSha, filePath: `/${page.filePath}`, url: page.url });
    } catch (err) {
      console.error(`${LOG} ${owner}/${repo}@${branch}: commit of ${group.length} page(s) failed — ${err.message}`);
      for (const { item } of group) results.push({ entryId: item.entry.id, ok: false, error: `[commit] ${err.message}` });
    }
  }
  return results;
}

// Renders the static HTML page and commits it plus the updated manifest into
// `output` (DEFAULT_STATIC_OUTPUT for the automatic fallback, or the
// resolvePseoOutputFolder() result for an explicit folder) in one commit.
async function publishStaticToFolder({ owner, repo, branch, headers, project, entry, content, siteProfile, output, urlPattern = null, LOG }) {
  // Rendering (siteProfile chrome/shell, canonical URL): renderStaticPageFile().
  const page = renderStaticPageFile({ project, entry, content, siteProfile, output, urlPattern });
  const { fileSlug, filePath } = page;

  console.log(`${LOG} publishing — repo=${owner}/${repo} branch=${branch} file=${filePath}`);

  const files = staticCommitFiles({ owner, repo, headers, output, pages: [page], siteProfile });
  const commitMessage = `pseo: publish "${entry?.keyword || fileSlug}"`;

  let commitSha;
  try {
    // Serialized per (external) project — a distinct namespace from this
    // app's own internal project_id locks (runExclusiveForProject already
    // keys purely by string, so prefixing avoids ever colliding with an
    // internal project that happens to share an id) — guards against two
    // concurrent publishes to the SAME external repo racing each other's
    // commit, same reasoning as githubSync.js's own git_sync stage.
    commitSha = await runExclusiveForProject(`external-target:${owner}/${repo}`, () =>
      commitFilesToRepo(owner, repo, branch, files, commitMessage, headers)
    );
  } catch (err) {
    throw new Error(`[commit] ${err.message}`);
  }
  console.log(`${LOG} commit pushed — sha=${commitSha}`);

  // "The system must verify the commit succeeded" (CLAUDE.md §16 item 6) —
  // re-fetches the commit by sha rather than trusting the write calls'
  // own 2xx responses alone, same "don't trust a prior step's own report"
  // principle as checkLive()'s role in the main pipeline (CLAUDE.md §7).
  let verifyRes;
  try {
    verifyRes = await githubFetch(`${GITHUB_API}/repos/${owner}/${repo}/commits/${commitSha}`, { headers });
  } catch (err) {
    throw new Error(`[verify commit] could not reach GitHub to confirm the commit: ${err.message}`);
  }
  if (!verifyRes.ok) {
    throw new Error(`[verify commit] commit ${commitSha} could not be confirmed on GitHub: HTTP ${verifyRes.status}`);
  }
  console.log(`${LOG} commit verified on GitHub — sha=${commitSha}`);

  // Deliberately does NOT claim the page is "live" — a commit landing is
  // the only thing actually confirmed here. If this repo is wired to
  // Vercel/Netlify/GitHub Pages/etc., that host may deploy it automatically,
  // but this codebase has no way to know that host's URL or watch its build
  // — falsely marking the page live without confirmation is exactly what
  // CLAUDE.md §16 item 6 forbids.
  if (!output.explicit) {
    return {
      ok: true,
      committed: true,
      live: false,
      liveUrl: null,
      commitSha,
      filePath: `/${filePath}`,
      ...(page.url ? { url: page.url } : {}), // only once the connection's URL was checked (urlPattern)
      repo: `${owner}/${repo}`,
      message:
        'Committed to GitHub. If this repository is connected to a CI/CD host (Vercel, Netlify, GitHub Pages, etc.), it may deploy automatically — deployment itself was not verified by this app.',
    };
  }

  // Explicit folder: `filePath` is the repository artifact (recorded as
  // page_path, used directly by delete) while `url` is the extensionless
  // public URL — resolveExpectedLiveUrl() prefers `url`, so live
  // verification checks the extensionless URL, never the .html file.
  const { publicPath, url } = page;
  return {
    ok: true,
    committed: true,
    live: false,
    liveUrl: null,
    commitSha,
    filePath: `/${filePath}`,
    publicPath,
    url,
    repo: `${owner}/${repo}`,
    message: `Committed ${filePath} to ${owner}/${repo}@${branch} (${commitSha.slice(0, 7)}). Expected public URL: ${url || publicPath} — live status is confirmed independently; if the site does not serve extensionless URLs for this folder, verification will report it.`,
  };
}

// Permanent-delete counterpart to publishToGithubTarget() above — removes a
// PSEO page's artifacts from the connected EXTERNAL repo (the delete
// feature's own path for a project like the one this pipeline actually
// publishes to via a user-connected GitHub target, e.g. client-motsb2b).
// Re-detects the site's routing/blog structure FRESH, exactly as
// tryPublishIntoSiteRouting() does at publish time — never trusts a stale
// siteProfile for a destructive operation. Delegates every actual
// removal/commit primitive to publishPage.js's removePageArtifacts(), the
// SAME shared function removePageFromRepo() (the internal-LPB-project path)
// uses, so the two publish surfaces can never drift out of sync on how a
// page is actually removed.
//
// `lockKey` is `external-target:${owner}/${repo}` — the EXACT SAME
// runExclusiveForProject() namespace publishToGithubTarget()'s own commit
// calls already use for this repo, so a delete and a concurrent publish to
// the same external repo can never race each other under two different
// lock keys.
export async function removePageFromGithubTarget({ target, entry }) {
  const LOG = '[pseo:publish:github-target]';
  const { owner, repo, branch: configBranch } = target.config || {};
  const branch = configBranch || 'main';
  if (!owner || !repo) throw new Error('[github-target] publish target is missing owner/repo configuration');

  const token = decryptCredential(target.encrypted_credentials);
  const headers = targetHeaders(token);

  const slugValue = (entry?.page_path || '').replace(/^\//, '');
  let staticFile;
  if (!slugValue) {
    // page_path is only recorded once a page is confirmed live, so a page
    // that was committed but never verified has none — derive its static
    // file from this target's output folder and the same slug publish used.
    const slugSource = entry?.keyword || entry?.generated_content?.meta?.title;
    const wasCommitted =
      COMMITTED_GENERATION_STATUSES.has(entry?.generation_status) || (entry?.generation_status === 'stopped' && entry?.stopped_at_stage === 'verifying');
    if (!wasCommitted || !slugSource) {
      console.log(`${LOG} delete — entry has no recorded page_path, nothing to remove from ${owner}/${repo}`);
      return { attempted: false, removed: [], notFound: [], reason: 'entry has no recorded page_path — never published' };
    }
    const output = resolvePseoOutputFolder(target.config) || DEFAULT_STATIC_OUTPUT;
    const slug = slugifyForFile(slugSource);
    staticFile = { filePath: output.fileFor(slug), manifestPath: output.manifestPath, slug };
    console.log(`${LOG} delete — no recorded page_path; derived static file ${staticFile.filePath}`);
  }

  if (staticFile) {
    return removePageArtifacts({ org: owner, repoName: repo, branch, headers, entry, siteProfile: null, lockKey: `external-target:${owner}/${repo}`, staticFile });
  }

  const structure = await readRepoBlogStructure({ owner, repoName: repo, ref: branch, headers, logId: `${owner}/${repo}` });
  // Only the three fields removePageArtifacts()/computeSlugPaths() actually
  // read — mirrors exactly what tryPublishIntoSiteRouting() already knows
  // about this repo at publish time (structure.appDir/routingFile/
  // blogStructure), just repackaged into the shape removePageArtifacts()
  // expects instead of being read as separate local variables the way the
  // publish path does.
  const siteProfile = {
    appDir: structure.appDir,
    routingFile: structure.routingFile,
    blogStructure: structure.blogStructure,
  };

  return removePageArtifacts({
    org: owner,
    repoName: repo,
    branch,
    headers,
    entry,
    siteProfile,
    lockKey: `external-target:${owner}/${repo}`,
  });
}
