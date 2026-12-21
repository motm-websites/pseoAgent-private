import { verifyGithubTarget, publishToGithubTarget, removePageFromGithubTarget } from './publishers/githubTargetPublisher.js';
import { verifyVercelTarget, deployToVercelTarget } from './publishers/vercelAdapter.js';
import { verifyVpsTarget, deployToVpsTarget, deleteFromVpsTarget } from './publishers/vpsAdapter.js';
import { verifyWordpressTarget, deployToWordpressTarget, deleteFromWordpressTarget } from './publishers/wordpressAdapter.js';
import { verifyS3Target, deployToS3Target, deleteFromS3Target } from './publishers/s3Adapter.js';

// Phase 2 of the universal Website Analyzer + Adapter architecture — the
// STANDARD ADAPTER CONTRACT only. This file does NOT select an adapter (that
// is Phase 3's `deploymentAdapterSelection.js`-based resolver) and does NOT
// change what any existing publisher does. It has ZERO current callers, by
// design: nothing in publishEntry.js/publishTargets.js/pseoRoutes.js is wired
// to read from this file in this phase.
//
// A "PseoAdapter" is `{ method, verifyAccess(ctx), publish(ctx), cleanup? }`.
// This shape is not invented — it is the minimum set of responsibilities
// already present, identically, across all four real publishers today:
//   - `method`      — the same string already used to key METHOD_ADAPTERS
//                      (publishTargets.js) and stored on `target.method`.
//   - `verifyAccess`— every publisher already exports a `verify*Target`
//                      function; all four ALREADY return the identical
//                      `{ok, error?}` shape (confirmed by reading each one),
//                      so this is a rename of the function, not a new shape.
//   - `publish`     — every publisher already exports a publish/deploy
//                      function; their return shapes genuinely differ today
//                      (`{ok, committed, live, liveUrl, ...}` for GitHub vs.
//                      `{success, provider, deploymentId, url, ...}` for the
//                      other three) — normalizeAdapterResult() below is the
//                      thin compatibility layer that reconciles this AT THE
//                      WRAPPER BOUNDARY ONLY, without touching any of the
//                      four real functions' own internals or return
//                      statements.
//   - `cleanup`     — OPTIONAL, because it isn't universal: GitHub/VPS/
//                      WordPress each have a real delete function, but
//                      Vercel deliberately has none (its own code already
//                      documents why: "no separately-deletable artifact").
//                      A contract that made this required would force a
//                      fabricated no-op for Vercel — exactly the kind of
//                      invented method this phase is told not to add.
//
// Deliberately NOT part of this contract: a "verify it's actually live"
// method. No existing adapter has one — liveCheck.js/publishEntry.js's
// decidePublishVerificationOutcome() are the sole, deliberately centralized
// arbiters of liveness today, and no adapter is ever allowed to claim `live`
// on its own. Adding a per-adapter verify-liveness method here would
// duplicate a responsibility that is correctly centralized elsewhere.

// Normalizes either of the two real publish-result shapes found in this
// codebase into one canonical `{ok, live, liveUrl, detail, raw}` — `raw`
// carries the untouched original result so nothing adapter-specific
// (commitSha, deploymentId, etc.) is ever lost, only unified at the top
// level. Never throws; an unrecognized shape degrades to `ok:false` with the
// original object still available under `raw`, the same "describe what
// happened, don't crash the caller" convention every detector in this
// codebase already follows.
export function normalizeAdapterResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, live: false, liveUrl: null, detail: 'Adapter returned no result', raw: raw ?? null };
  }
  if (typeof raw.success === 'boolean') {
    // vercelAdapter.js / vpsAdapter.js / wordpressAdapter.js's shared shape.
    return { ok: raw.success, live: false, liveUrl: raw.url ?? null, detail: raw.message ?? null, raw };
  }
  if (typeof raw.ok === 'boolean') {
    // githubTargetPublisher.js's shape (already has `live`/`liveUrl` natively).
    return { ok: raw.ok, live: Boolean(raw.live), liveUrl: raw.liveUrl ?? null, detail: raw.message ?? raw.detail ?? null, raw };
  }
  return { ok: false, live: false, liveUrl: null, detail: 'Adapter returned an unrecognized result shape', raw };
}

// Normalizes a verify-result — trivial today since all four real verify
// functions already return the identical `{ok, error?}` shape; this exists
// so a caller of the CONTRACT never has to know that verify calls it
// `error` while publish calls it `detail` — one vocabulary across both.
export function normalizeVerifyResult(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.ok !== 'boolean') {
    return { ok: false, detail: 'Adapter returned an unrecognized verify result shape', raw: raw ?? null };
  }
  return { ok: raw.ok, detail: raw.error ?? null, raw };
}

// Checks a candidate object against the minimum contract — `method` (a
// non-empty string), `verifyAccess`/`publish` (functions; both required,
// since every real adapter has both), and `cleanup` (if present at all, must
// be a function — never required, since Vercel legitimately has none).
// Returns `{ok, errors}` rather than throwing, so a caller (e.g. a future
// Phase 3 resolver validating its own registry at startup) can decide what
// to do with an invalid entry instead of crashing on it.
export function validateAdapterShape(adapter) {
  const errors = [];
  if (!adapter || typeof adapter !== 'object') {
    return { ok: false, errors: ['Adapter must be an object'] };
  }
  if (typeof adapter.method !== 'string' || !adapter.method.trim()) {
    errors.push('Adapter must have a non-empty string `method`');
  }
  if (typeof adapter.verifyAccess !== 'function') {
    errors.push('Adapter must implement `verifyAccess(ctx)`');
  }
  if (typeof adapter.publish !== 'function') {
    errors.push('Adapter must implement `publish(ctx)`');
  }
  if (adapter.cleanup !== undefined && typeof adapter.cleanup !== 'function') {
    errors.push('If present, `cleanup` must be a function');
  }
  return { ok: errors.length === 0, errors };
}

// ---- Thin, non-modifying wrappers around the four real publishers ----
// Each one imports and calls the REAL existing function completely
// unchanged — no publisher's own logic, return statement, or exports are
// touched anywhere in this file. `profile` (the Phase 1 WebsiteProfile) is
// accepted uniformly by every `publish(ctx)` below, since the contract is
// technology-agnostic, but is only actually forwarded to the two real
// functions that already accept a site profile today (GitHub, VPS) — never
// invented for the two that don't (Vercel, WordPress).

export const githubAdapter = {
  method: 'github',
  async verifyAccess({ config, token }) {
    return normalizeVerifyResult(await verifyGithubTarget({ owner: config?.owner, repo: config?.repo, token }));
  },
  async publish({ target, project, entry, content, blueprint, profile }) {
    return normalizeAdapterResult(
      await publishToGithubTarget({ target, project, entry, content, blueprint, siteProfile: profile })
    );
  },
  async cleanup({ target, entry }) {
    return normalizeAdapterResult(await removePageFromGithubTarget({ target, entry }));
  },
};

export const vercelAdapter = {
  method: 'vercel',
  async verifyAccess({ config, token }) {
    return normalizeVerifyResult(await verifyVercelTarget({ config, token }));
  },
  async publish({ target, entry }) {
    // deployToVercelTarget() has no `profile`/`content`/`blueprint` parameter
    // at all today (it deploys whatever the connected git source already
    // contains) — `profile` is accepted by this contract method for
    // uniformity but has nothing to forward it to here, matching the real
    // function's own, already-correct signature exactly.
    return normalizeAdapterResult(await deployToVercelTarget({ target, entry }));
  },
  // No `cleanup` — deliberately absent. Vercel's own code documents why: it
  // has no separately-deletable artifact (it always serves whatever the
  // connected GitHub source currently contains). Adding a no-op here would
  // fabricate a capability that doesn't exist.
};

export const vpsAdapter = {
  method: 'vps',
  async verifyAccess({ config, token }) {
    return normalizeVerifyResult(await verifyVpsTarget({ config, token }));
  },
  async publish({ target, project, entry, content, profile }) {
    return normalizeAdapterResult(await deployToVpsTarget({ target, project, entry, content, siteProfile: profile }));
  },
  async cleanup({ target, entry }) {
    return normalizeAdapterResult(await deleteFromVpsTarget({ target, entry }));
  },
};

export const wordpressAdapter = {
  method: 'wordpress',
  async verifyAccess({ config, token }) {
    return normalizeVerifyResult(await verifyWordpressTarget({ config, token }));
  },
  async publish({ target, entry, content }) {
    // deployToWordpressTarget() has no `profile`/`blueprint` parameter today
    // — same reasoning as vercelAdapter.publish() above.
    return normalizeAdapterResult(await deployToWordpressTarget({ target, entry, content }));
  },
  async cleanup({ target, entry }) {
    return normalizeAdapterResult(await deleteFromWordpressTarget({ target, entry }));
  },
};

// A convenience collection for a future (Phase 3) resolver to iterate over —
// exported here purely as data, not wired into any dispatch anywhere in this
// phase. Keyed by `method` to mirror publishTargets.js's own
// METHOD_ADAPTERS shape.
export const s3Adapter = {
  method: 's3',
  async verifyAccess({ config, token }) {
    return normalizeVerifyResult(await verifyS3Target({ config, token }));
  },
  async publish({ target, project, entry, content, profile }) {
    return normalizeAdapterResult(await deployToS3Target({ target, project, entry, content, siteProfile: profile }));
  },
  async cleanup({ target, entry }) {
    return normalizeAdapterResult(await deleteFromS3Target({ target, entry }));
  },
};

export const STANDARD_ADAPTERS = {
  github: githubAdapter,
  vercel: vercelAdapter,
  vps: vpsAdapter,
  wordpress: wordpressAdapter,
  s3: s3Adapter,
};
