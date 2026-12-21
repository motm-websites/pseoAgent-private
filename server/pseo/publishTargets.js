import { supabase } from '../lib/supabase.js';
import { encryptCredential, hasEncryptionKey } from '../lib/credentialsCrypto.js';
import { publishToGithubTarget, verifyGithubTarget, validatePseoOutputFolder } from './publishers/githubTargetPublisher.js';
import { verifyVercelTarget, deployToVercelTarget } from './publishers/vercelAdapter.js';
import { verifyVpsTarget, deployToVpsTarget } from './publishers/vpsAdapter.js';
import { verifyWordpressTarget, deployToWordpressTarget } from './publishers/wordpressAdapter.js';
import { verifyNextjsTarget, publishToNextjsTarget } from './publishers/nextjsPublisher.js';
import { verifyS3Target, deployToS3Target } from './publishers/s3Adapter.js';

// Swappable external-publishing-target architecture (CLAUDE.md §16):
// publishEntry.js calls publishViaTarget() below without knowing or caring
// which method is actually connected. 'github' and 'nextjs' keep their own
// special-cased dispatch (both commit to GitHub; nextjs generates Next.js
// components). Every method added since ("Final Stage: Deployment Integration"
// — vercel/vps/wordpress) goes through METHOD_ADAPTERS below instead: one small
// registry entry plus one file under publishers/, exactly as this comment
// originally anticipated — publishEntry.js itself never needed to change for
// any of them.
const SUPPORTED_METHODS = ['github', 'nextjs', 'vercel', 'vps', 'wordpress', 's3'];

const METHOD_ADAPTERS = {
  vercel: { verifyAccess: verifyVercelTarget, deploy: deployToVercelTarget },
  vps: { verifyAccess: verifyVpsTarget, deploy: deployToVpsTarget },
  wordpress: { verifyAccess: verifyWordpressTarget, deploy: deployToWordpressTarget },
  s3: { verifyAccess: verifyS3Target, deploy: deployToS3Target },
};

// Never returns encrypted_credentials — this is the ONLY shape a publish
// target is allowed to leave this module in in response to anything a
// client can see (CLAUDE.md §16 security requirements: never return the
// token). Internal callers that need the actual credential (publishViaTarget
// below) read `encrypted_credentials` directly off the raw Supabase row,
// never through this function.
export function serializePublishTarget(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    method: row.method,
    config: row.config || {},
    status: row.status,
    connected: row.status === 'verified',
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Multi-connection support ("Final Stage: Deployment Integration",
// supabase/schema.sql's `unique(project_id, method)`) — a project can now
// hold up to one row PER METHOD at once. `method` itself is the
// source-vs-deployment split: 'github' and 'nextjs' are SOURCE methods (they
// commit pages to GitHub), the other three are DEPLOYMENT-only methods (they
// make a committed/generated page live). No separate `role` column was added —
// `method` already disambiguates this everywhere it matters.
const SOURCE_METHODS = ['github', 'nextjs'];
const DEPLOYMENT_METHODS = ['vercel', 'vps', 'wordpress', 's3'];

// Scoped by project_id + user_id — same ownership convention as every other
// PSEO table (CLAUDE.md §9/§14). Returns EVERY row for the project (any
// status — pending/verified/failed), RAW (including encrypted_credentials)
// — callers that only need to show connection status to a client MUST go
// through serializePublishTarget() before responding. Mirrors
// routes/domains.js's GET /:projectId pattern for lpb_custom_domains, the
// existing multi-row-per-project precedent in this codebase.
export async function getPublishTargetsForProject(projectId, userId) {
  const { data, error } = await supabase
    .from('lpb_pseo_publish_targets')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', userId)
    .order('created_at', { ascending: true });
  if (error) {
    console.error('[pseo:publish-targets] lookup failed:', error);
    return [];
  }
  return data || [];
}

// Used by publishEntry.js (no user_id in scope there — a PSEO publish is
// already gated by the caller having proven ownership of the project
// earlier in the same request) — every VERIFIED row for a project,
// regardless of method. The three functions below are the actual call
// sites everything else uses; this is only their shared query.
export async function getVerifiedPublishTargets(projectId) {
  const { data, error } = await supabase
    .from('lpb_pseo_publish_targets')
    .select('*')
    .eq('project_id', projectId)
    .eq('status', 'verified');
  if (error) {
    console.error('[pseo:publish-targets] verified-targets lookup failed:', error);
    return [];
  }
  return data || [];
}

// Pure — picks the SOURCE target (method='github') out of an already-
// fetched list of verified rows. Extracted from getVerifiedSourceTarget()
// below specifically so this selection logic is unit-testable without any
// Supabase I/O, matching this codebase's own established convention (see
// pseoRoutes.test.js's deriveExternalProjectName() extraction).
// Same most-recently-verified tie-break as pickDeploymentTarget() below, for
// the case where both a 'github' and a 'nextjs' source row exist.
export function pickSourceTarget(targets) {
  const sourceTargets = (targets || [])
    .filter((t) => SOURCE_METHODS.includes(t.method))
    .sort((a, b) => new Date(b.verified_at || 0) - new Date(a.verified_at || 0));
  return sourceTargets[0] || null;
}

// Pure — picks the DEPLOYMENT target (vercel/vps/wordpress) out of an
// already-fetched list of verified rows. In the ordinary case at most one
// deployment method is connected at all; if more than one somehow is, the
// most-recently-verified one wins — a deliberate, documented tie-break, not
// an arbitrary one.
export function pickDeploymentTarget(targets) {
  const deploymentTargets = (targets || [])
    .filter((t) => DEPLOYMENT_METHODS.includes(t.method))
    .sort((a, b) => new Date(b.verified_at || 0) - new Date(a.verified_at || 0));
  return deploymentTargets[0] || null;
}

// The project's verified 'github' SOURCE connection, if any — at most one
// can exist (unique(project_id, method)), so this is unambiguous.
export async function getVerifiedSourceTarget(projectId) {
  return pickSourceTarget(await getVerifiedPublishTargets(projectId));
}

// The project's verified DEPLOYMENT connection (vercel/vps/wordpress), if
// any — see pickDeploymentTarget()'s own comment for the tie-break rule.
export async function getVerifiedDeploymentTarget(projectId) {
  return pickDeploymentTarget(await getVerifiedPublishTargets(projectId));
}

// Runs a READ-ONLY check against the target's actual service — confirms the
// repo exists, is accessible, and the token has write access — WITHOUT
// making any commit (CLAUDE.md §16 item 3: "Do NOT perform an actual commit
// during verification"). Returns { ok, detail } / { ok, error }.
export async function verifyTargetCredentials({ method, config, token }) {
  if (method === 'github') {
    return verifyGithubTarget({ owner: config.owner, repo: config.repo, token, pseoOutputFolder: config.pseoOutputFolder });
  }
  if (method === 'nextjs') {
    return verifyNextjsTarget({ config, token });
  }
  const adapter = METHOD_ADAPTERS[method];
  if (!adapter) return { ok: false, error: `Unsupported publishing method: "${method}"` };
  return adapter.verifyAccess({ config, token });
}

// Creates or replaces this project's publish target FOR THIS METHOD (one row
// per (project, method) — see schema.sql's `unique(project_id, method)`, the
// "Final Stage: Deployment Integration" multi-connection support) — running
// verification FIRST and only persisting anything if it passes, so an
// invalid token/repo is never stored at all, encrypted or not. Connecting a
// SECOND method (e.g. 'vercel' after 'github') adds a new row rather than
// replacing the first — that's the whole point of the composite key.
// Returns { ok, target } or { ok, error }.
export async function saveAndVerifyPublishTarget({ projectId, userId, method, config, token }) {
  if (!SUPPORTED_METHODS.includes(method)) {
    return { ok: false, error: `Unsupported publishing method: "${method}". Supported: ${SUPPORTED_METHODS.join(', ')}` };
  }
  if (!hasEncryptionKey()) {
    return { ok: false, error: 'Server is not configured for secure credential storage (CREDENTIALS_ENCRYPTION_KEY is not set) — contact an administrator.' };
  }

  const verification = await verifyTargetCredentials({ method, config, token });
  // GitHub's optional output folder is stored normalized, and omitted when
  // empty or invalid — never as a raw or empty string.
  if (method === 'github' && config && 'pseoOutputFolder' in config) {
    const { pseoOutputFolder, ...rest } = config;
    const folder = validatePseoOutputFolder(pseoOutputFolder);
    // Typing the repository's own name here (a common setup mistake) means
    // "the whole repo", not a folder called that: use the automatic folder.
    const isRepoName = folder.ok && folder.value && folder.value.toLowerCase() === String(rest.repo || '').trim().toLowerCase();
    config = folder.ok && folder.value && !isRepoName ? { ...rest, pseoOutputFolder: folder.value } : rest;
  }
  if (!verification.ok) {
    // Record the failed attempt (status='failed') WITHOUT ever storing the
    // rejected credential — a bad token is never worth encrypting and
    // keeping around, and doing so would just be one more copy of a secret
    // that's already known-invalid to leak.
    await supabase
      .from('lpb_pseo_publish_targets')
      .upsert(
        { project_id: projectId, user_id: userId, method, config, encrypted_credentials: null, status: 'failed', updated_at: new Date().toISOString() },
        { onConflict: 'project_id,method' }
      );
    return { ok: false, error: verification.error || 'Verification failed' };
  }

  const encrypted = encryptCredential(token);
  // Merges verification-derived defaults into config so the caller never has
  // to already know/re-type them — same convention for every method:
  // github's own `defaultBranch`, and now Vercel's real project `name`
  // (required by POST /v13/deployments, server/pseo/publishers/
  // vercelAdapter.js's real-deployment path — cheaper to capture once here
  // than re-fetch on every publish).
  const mergedConfig = {
    ...config,
    ...(verification.defaultBranch ? { branch: config.branch || verification.defaultBranch } : {}),
    ...(verification.projectName ? { projectName: config.projectName || verification.projectName } : {}),
    // Facts a check found that publishing needs (e.g. S3's CloudFront origin type).
    ...(verification.configPatch || {}),
  };

  const { data, error } = await supabase
    .from('lpb_pseo_publish_targets')
    .upsert(
      {
        project_id: projectId,
        user_id: userId,
        method,
        config: mergedConfig,
        encrypted_credentials: encrypted,
        status: 'verified',
        verified_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'project_id,method' }
    )
    .select()
    .single();
  if (error) {
    console.error('[pseo:publish-targets] Supabase upsert failed:', error);
    return { ok: false, error: error.message };
  }

  console.log(`[pseo:publish-targets] verified + saved — projectId=${projectId} method=${method}`);
  return { ok: true, target: data };
}

export async function deletePublishTarget(id, userId) {
  const { error } = await supabase.from('lpb_pseo_publish_targets').delete().eq('id', id).eq('user_id', userId);
  if (error) {
    console.error('[pseo:publish-targets] delete failed:', error);
    return { ok: false, error: error.message };
  }
  return { ok: true };
}

// The adapter dispatch publishEntry.js calls — see CLAUDE.md §16's
// "publishEntry() -> determine publishing target -> if external target
// exists: externalPublisher.publish(...)" architecture. `target` is the RAW
// row (with encrypted_credentials) as returned by getVerifiedSourceTarget()/
// getVerifiedDeploymentTarget() above — decryption happens inside the
// method-specific publisher, never here, so this dispatcher itself never
// touches the plaintext secret.
// `siteProfile` (optional, site-aware PSEO rendering pass) is threaded
// generically to every method here, so a future adapter that needs it never
// requires a second change to this dispatcher. 'vps' consumes it today
// (deployToVpsTarget() -> deployViaSftp() -> renderStaticHtmlPage()).
// 'github' and 'nextjs' both need it for smart routing into the target repo's
// own structure — see publishToGithubTarget() and publishToNextjsTarget().
// 'vercel' has no rendering role of its own (deploys whatever the connected
// GitHub source already committed). 'wordpress' deliberately never receives
// siteProfile — see wordpressAdapter.js and renderContentBodyHtml()'s comments.
export async function publishViaTarget({ target, project, entry, content, blueprint, siteProfile }) {
  if (target.method === 'github') {
    return publishToGithubTarget({ target, project, entry, content, blueprint, siteProfile });
  }
  if (target.method === 'nextjs') {
    return publishToNextjsTarget({ target, project, entry, content, blueprint, siteProfile });
  }
  const adapter = METHOD_ADAPTERS[target.method];
  if (!adapter) throw new Error(`Unsupported publish target method: "${target.method}"`);
  return adapter.deploy({ target, project, entry, content, blueprint, siteProfile });
}

export { SUPPORTED_METHODS, SOURCE_METHODS, DEPLOYMENT_METHODS };
