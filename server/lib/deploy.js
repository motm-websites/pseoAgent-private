import { supabase } from './supabase.js';
import { setStage } from './stages.js';
import { inspectBuildOutput, unsupportedOutputMessage, isMissingDistError, missingDistMessage } from './buildOutput.js';

const DOMAIN_SUFFIX = 'b2botix.ai';
const LIVE_CHECK_RETRIES = 3;
const LIVE_CHECK_DELAY_MS = 10000; // 3 tries over ~30s, covers DNS/Caddy propagation right after reload
// A brand-new subdomain's TLS certificate is issued on-demand, on its first
// HTTP-01 request (see vps-deploy-service/README.md's TLS section) — that
// provisioning round-trip can occasionally run longer than the ~30s budget
// above. Only the very first deploy of a project needs this wider window;
// every redeploy after that already has a valid cert, so it keeps the
// tighter default.
const FIRST_DEPLOY_LIVE_CHECK_RETRIES = 6; // 6 tries over ~60s

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ==== Deploy providers ====
// Swappable mechanism for actually landing the built site somewhere live.
// Selected by DEPLOY_PROVIDER (env, optional, default 'vps_service'; see
// CLAUDE.md §4/§7). Each provider takes { repoFullName, slug, subdomain,
// appDir } and returns { ok, liveUrl, detail } or throws — runDeployment()
// normalizes both, same pattern as githubSync.js's export providers.
// checkLive() below runs regardless of provider — a provider reporting ok is
// necessary but never sufficient for 'live', same principle as
// waitForPush() there.

// Exported for server/pseo/publishPage.js (CLAUDE.md §14, page-generation
// pipeline step 7) — a PSEO publish triggers the exact same VPS deploy
// service call as the main pipeline (it's a full site redeploy, not a
// page-only update; the new page just comes along for the ride since App.tsx
// now routes to it), so it reuses this rather than duplicating the request
// shape/error handling.
export async function deployViaVpsService({ repoFullName, slug, subdomain, appDir, static: isStatic }, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  // The deploy service builds and serves <appDir>/dist, or (`static: true`)
  // serves <appDir> as committed; it never guesses from the repo. So read
  // where this repo's build actually ends up (buildOutput.js): plain HTML
  // sites, and sites whose build only runs repo scripts (client-n-tex), are
  // static; a site that builds somewhere else (build/, out/, .next) can't be
  // served and gets a plain message instead of a failed build. When the repo
  // can't be read, the old path (build, expect dist/) is kept.
  if (isStatic === undefined) {
    const plan = await (deps.inspectBuildOutput || inspectBuildOutput)(repoFullName, appDir, { fetchImpl });
    if (plan) console.log(`[deploy] ${repoFullName}${appDir ? `/${appDir}` : ''}: ${plan.reason}`);
    if (plan?.kind === 'unsupported') return { ok: false, detail: unsupportedOutputMessage(plan, appDir), buildOutput: plan };
    isStatic = plan?.kind === 'static';
  }

  let result = await postDeploy({ repo: repoFullName, slug, subdomain, appDir, ...(isStatic ? { static: true } : {}) }, fetchImpl);

  // Safety net: if the GitHub check above couldn't tell (network/auth) and
  // the service still tried npm on a repo with no package.json, retry once
  // as a static site instead of failing the page.
  if (!result.ok && !isStatic && isMissingPackageJsonError(result.detail)) {
    console.warn(`[deploy] ${repoFullName} has no package.json — retrying as a static site`);
    result = await postDeploy({ repo: repoFullName, slug, subdomain, appDir, static: true }, fetchImpl);
  }
  // The service's "build did not produce a dist/ directory", in plain words.
  if (!result.ok && isMissingDistError(result.detail)) result = { ...result, detail: missingDistMessage(appDir) };
  return result;
}

// A whole-site build can legitimately take minutes, but never this long. Without
// a limit, one hung build kept its page "publishing" (and its lock held) until
// the next server restart.
export const DEPLOY_REQUEST_TIMEOUT_MS = Number(process.env.DEPLOY_REQUEST_TIMEOUT_MS) || 15 * 60 * 1000;

async function postDeploy(body, fetchImpl) {
  try {
    const res = await fetchImpl(`${process.env.DEPLOY_SERVICE_URL}/deploy`, {
      signal: AbortSignal.timeout(DEPLOY_REQUEST_TIMEOUT_MS),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.DEPLOY_SERVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) return { ok: true, liveUrl: data.liveUrl };
    // `status` lets callers retry 409 (already building) / 429 (rate limit).
    return { ok: false, status: res.status, detail: data.error || `Deploy service HTTP ${res.status}` };
  } catch (err) {
    if (err?.name === 'TimeoutError') return { ok: false, detail: `Deploy service did not answer within ${Math.round(DEPLOY_REQUEST_TIMEOUT_MS / 60000)} minutes` };
    return { ok: false, detail: `Deploy service request failed: ${err.message}` };
  }
}

export function isMissingPackageJsonError(detail) {
  return typeof detail === 'string' && /ENOENT/i.test(detail) && /package\.json/i.test(detail);
}

// Placeholder, not built out — see CLAUDE.md §7 for how to switch
// (DEPLOY_PROVIDER=ssh).
async function deployViaSsh() {
  throw new Error('not implemented — SSH deploy provider, see CLAUDE.md');
}

const DEPLOY_PROVIDERS = { vps_service: deployViaVpsService, ssh: deployViaSsh };

// A provider reporting ok only proves Caddy reloaded, not that the site
// actually serves — DNS could be wrong, the build could be empty, Caddy
// could 502. 'live' is the one stage a human trusts without double-checking,
// so this is the safety net: a couple of retries over ~30s, independent of
// which provider ran.
// Exported for server/pseo/publishPage.js — same reasoning as
// deployViaVpsService above: one canonical live-check implementation
// (retry count/delay) shared by the main pipeline and PSEO publishing,
// rather than a second copy that could quietly drift out of sync.
//
// `shouldStop` (optional, default never-stop) lets a caller cooperatively
// cancel this retry loop — checked once per iteration, right beside the
// existing inter-attempt delay, so it can only take effect between attempts,
// never mid-fetch. Only server/pseo/publishPage.js passes one today; the
// main (non-PSEO) pipeline caller below never does, so its behavior is
// completely unchanged. Returns `{ reachable, stopped }` rather than a bare
// boolean specifically so a caller can tell "genuinely never came up" apart
// from "the user asked us to stop checking" — both looked identical under
// the old boolean-only return, which is exactly the gap that made
// publishPage.js unable to honor a Stop request cleanly.
export async function checkLive(liveUrl, retries = LIVE_CHECK_RETRIES, shouldStop = () => false) {
  for (let attempt = 0; attempt < retries; attempt++) {
    if (shouldStop()) return { reachable: false, stopped: true };
    try {
      const res = await fetch(liveUrl, { redirect: 'follow' });
      if (res.ok) return { reachable: true, stopped: false };
    } catch {
      // not reachable yet — fall through to retry
    }
    if (attempt < retries - 1) await delay(LIVE_CHECK_DELAY_MS);
  }
  return { reachable: false, stopped: false };
}

// Orchestration — mechanism-agnostic, doesn't change when providers are
// swapped. Only ever proceeds if validation has reached 'done' for this row,
// OR the row is already at 'deployment'/'live' (which can only happen if
// validation already passed to get there — this second case is what lets
// routes/generations.js's "resume" endpoint re-trigger a stuck deployment
// without needing to fake the row back to a 'validation'/'done' state).
// Checked here directly, not just enforced by where it's called from, so
// the gate holds even if this ever gets called from somewhere else later.
export async function runDeployment(generationId, projectId, repoFullName) {
  const { data: gen } = await supabase
    .from('lpb_generations')
    .select('stage, stage_status')
    .eq('id', generationId)
    .single();
  const validationDone = gen?.stage === 'validation' && gen?.stage_status === 'done';
  // Added alongside the new image_verification stage (see imageVerify.js),
  // which now runs between validation and deployment and moves the row's
  // stage to 'image_verification' on success before calling this function —
  // without this, the gate below would no-op on every real generation once
  // that stage exists, since the row would no longer be sitting at
  // 'validation'/'done' by the time runDeployment() is actually invoked.
  const imagesVerified = gen?.stage === 'image_verification' && gen?.stage_status === 'done';
  const alreadyDeploying = gen?.stage === 'deployment' || gen?.stage === 'live';
  if (!validationDone && !imagesVerified && !alreadyDeploying) return;

  await setStage(generationId, 'deployment', 'running');

  const providerName = process.env.DEPLOY_PROVIDER || 'vps_service';
  const provider = DEPLOY_PROVIDERS[providerName];
  if (!provider) {
    await setStage(generationId, 'deployment', 'failed', `Unknown DEPLOY_PROVIDER: ${providerName}`);
    return;
  }

  const slug = projectId;
  const subdomain = `${slug}.${DOMAIN_SUFFIX}`;

  // Whether this project has ever gone live before determines the live-check
  // budget below — a first deploy's subdomain needs room for on-demand cert
  // issuance, a redeploy's doesn't (see the constant's comment above).
  // app_dir is set by validate.js once it detects where the real Vite site
  // lives inside the pushed repo (the Agent's workspace is a pnpm monorepo,
  // not just the site itself) — '' (repo root) if never detected, which
  // keeps this backward-compatible with any repo shaped the simple way.
  const { data: projectBefore } = await supabase
    .from('lpb_projects')
    .select('live_url, app_dir')
    .eq('id', projectId)
    .single();
  const isFirstDeploy = !projectBefore?.live_url;
  const appDir = projectBefore?.app_dir || '';

  let result;
  try {
    result = await provider({ repoFullName, slug, subdomain, appDir });
  } catch (err) {
    result = { ok: false, detail: err.message };
  }

  await supabase
    .from('lpb_generations')
    .update({ deploy_result: { provider: providerName, ...result } })
    .eq('id', generationId);

  if (!result.ok) {
    await setStage(generationId, 'deployment', 'failed', result.detail || 'Deploy failed');
    return;
  }

  await setStage(generationId, 'deployment', 'done');

  const { reachable } = await checkLive(result.liveUrl, isFirstDeploy ? FIRST_DEPLOY_LIVE_CHECK_RETRIES : LIVE_CHECK_RETRIES);
  if (!reachable) {
    await setStage(generationId, 'live', 'failed', `Deployed but ${result.liveUrl} did not respond OK after retries`);
    return;
  }

  await supabase.from('lpb_projects').update({ live_url: result.liveUrl, subdomain }).eq('id', projectId);
  await setStage(generationId, 'live', 'done');
}
