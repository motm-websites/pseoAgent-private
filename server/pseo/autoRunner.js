import { supabase } from '../lib/supabase.js';
import { generatePlan } from './plannerAgent.js';
import { readSiteProfile } from './readSite.js';
import { analyzeContentGaps } from './contentGapAnalysis.js';
import { getContentForEntry, publishEntry, buildAiConfig } from './publishEntry.js';
import { isStopRequested, clearStopRequest } from './runCancellation.js';
import { acquireEntryPublish, endEntryPublish } from './entryLocks.js';
import { enrichEntryWithNotes } from './bulkEntryNotes.js';

// The PSEO Agent workflow: "Analyze -> plan -> Page 1 (generate -> publish ->
// verify live/committed) -> ONLY THEN Page 2 -> Page 3 -> ...". Strictly
// sequential — one page is fully generated AND published (and independently
// live-verified) before the next page is even generated. This used to be two
// distinct batch phases ("generate every page, THEN publish every page") —
// that shape was removed: it meant a late page's failure only surfaced after
// every earlier page had already been generated (spending real Claude/SerpAPI
// calls for nothing), and it made "stop the run the moment a page fails"
// impossible to express cleanly. The run now stops immediately the first time
// ANY page fails (at generation or at publish) — later pages are never
// generated or published, and every already-completed page is left exactly
// as it is. `processEntriesSequentially()` below is the one shared engine
// both a fresh run (startAutoRun) and a resumed run (startResumeRun) drive —
// see that function's own comment for exactly how resume avoids ever
// restarting from page 1 or regenerating an already-saved page.
// Deliberately NOT a new stage-tracked table like the main pipeline's STAGES
// (CLAUDE.md §7) — this reuses lpb_pseo_entries.generation_status
// (schema.sql) as the single source of per-page progress, and an in-memory
// `activeRuns` Set (same "in-memory Map of in-flight work" pattern as
// buildPoller.js's activePolls) as the single source of "is a run currently
// in progress for this project" — good enough for a fire-and-forget,
// single-server-instance background job, same convention as every other
// async pipeline stage in this codebase (CLAUDE.md §7's build poller, §14's
// PSEO scheduler).

const activeRuns = new Set(); // project ids with a run currently in progress

export function isAutoRunActive(projectId) {
  return activeRuns.has(projectId);
}

// `extraFields` (optional) merges additional columns into the same update —
// added specifically so the new stop-related bookkeeping (stopped_by_user,
// stopped_at_stage) can go through this one existing writer instead of a
// second, parallel direct-Supabase-update path. Every existing 2-arg/3-arg
// call site is unaffected (extraFields defaults to {}).
async function setEntryStatus(entryId, generation_status, generation_error = null, extraFields = {}) {
  const { error } = await supabase.from('lpb_pseo_entries').update({ generation_status, generation_error, ...extraFields }).eq('id', entryId);
  if (error) console.error(`[pseo:auto-run] failed to update entry ${entryId} status to "${generation_status}":`, error);
}

// Restart recovery — the counterpart to buildPoller.js's
// resumeInterruptedPolls() (CLAUDE.md §7), for the exact same reason: the
// `activeRuns` Set above is in-memory only, so a server crash or restart
// (including a plain `node --watch` reload during development) mid-run
// silently abandons whatever page was mid-flight, stranding its row at
// 'queued'/'generating'/'publishing' forever — no code path ever revisits it
// once the process that owned it is gone. Called once at boot (server/
// index.js, right alongside resumeInterruptedPolls()), before `activeRuns`
// has ever had anything added to it: on a freshly-started process, ANY entry
// still sitting in one of these non-terminal statuses necessarily belongs to
// a run this process was never tracking, so there's no ambiguity to resolve
// (unlike buildPoller.js's version, which has to check whether a poll's
// original deadline has actually passed — there's no equivalent "maybe still
// legitimately in progress" case here). Marks each one `failed` with a clear,
// specific reason so it surfaces in the UI exactly like any other failure —
// retriable via the existing "Retry Page" button (PseoAgentRun.jsx), which
// already handles both "failed at generation" (regenerates from scratch) and
// "failed at publish" (reuses saved content) correctly.
export async function resumeInterruptedAutoRuns() {
  // 'verifying' added alongside the original three — same crash-artifact
  // reasoning: a server restart mid-live-check leaves a row stranded there
  // exactly as it would at 'generating'/'publishing'. 'stopped' is
  // deliberately NOT included — that's a resolved, intentional state (the
  // user asked for it), not something a restart could have interrupted mid-
  // flight in a way that needs recovering from.
  const STUCK_STATUSES = ['queued', 'generating', 'publishing', 'verifying'];
  const { data: stuckEntries, error } = await supabase
    .from('lpb_pseo_entries')
    .select('id, project_id, keyword, generation_status')
    .in('generation_status', STUCK_STATUSES);
  if (error) {
    console.error('[pseo:auto-run] resumeInterruptedAutoRuns() lookup failed:', error);
    return;
  }
  if (!stuckEntries?.length) return;

  console.log(
    `[pseo:auto-run] found ${stuckEntries.length} page(s) stranded by a server restart mid-run — marking failed so they're retriable`
  );
  for (const entry of stuckEntries) {
    console.log(`[pseo:auto-run] resuming — entryId=${entry.id} projectId=${entry.project_id} keyword="${entry.keyword}" wasAt="${entry.generation_status}"`);
    await setEntryStatus(
      entry.id,
      'failed',
      `Interrupted by a server restart while this page was "${entry.generation_status}" — click Retry Page to try again.`
    );
  }
}

// A page is done-for-good once it reaches any of these — never regenerated
// or republished again automatically by any run (fresh or resumed); a human
// must explicitly click Re-publish. Read this as "auto-run should not touch
// this row again," not as "this page is definitely live" — 'committed' and
// 'verification_failed' both belong here despite NOT being confirmed live,
// exactly like 'live' does. 'committed' counts as a completed, non-failure
// outcome (CLAUDE.md §16: a GitHub commit landing but not being
// independently confirmed live within the timeout is a normal, honest
// outcome for a target with no visible CI/CD, not a pipeline failure).
// 'verification_failed' (a DEFINITIVE, non-retryable verification failure —
// e.g. a reproduced 404/client-side-routing-not-found, liveCheck.js) is the
// same kind of "don't auto-retry, a human needs to look at this" outcome —
// only 'failed' stops a run outright; 'stopped' is deliberately excluded
// from this set so a project-level Resume naturally picks it back up.
const SUCCESS_STATUSES = new Set(['live', 'committed', 'verification_failed']);

// lpb_pseo_plans.status of a plan created by "Automated pages" (POST
// /bulk/start). Free-text column, no schema change: other plans use 'draft'
// or 'active', and nothing filters plans by status.
export const BULK_PLAN_STATUS = 'bulk';

// generation_status of a daily drip page (dripCampaigns.js) waiting for its
// day, and of one left over when its campaign was cancelled. Neither is in
// resumeInterruptedAutoRuns()'s STUCK_STATUSES, so a restart leaves them be.
export const DRIP_WAITING_STATUS = 'drip_waiting';
export const DRIP_CANCELLED_STATUS = 'drip_cancelled';
const NOT_FOR_RESUME_STATUSES = new Set([DRIP_WAITING_STATUS, DRIP_CANCELLED_STATUS]);

async function defaultFetchEntry(id) {
  const { data, error } = await supabase.from('lpb_pseo_entries').select('*').eq('id', id).single();
  if (error) {
    console.error(`[pseo:auto-run] failed to fetch entry ${id}:`, error);
    return null;
  }
  return data;
}

async function defaultFetchLatestPlan(projectId) {
  const { data, error } = await supabase
    .from('lpb_pseo_plans')
    .select('*')
    .eq('project_id', projectId)
    .order('month_index', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error(`[pseo:auto-run] failed to fetch latest plan for project ${projectId}:`, error);
    return null;
  }
  return data;
}

async function defaultFetchPlanEntries(planId) {
  const { data, error } = await supabase.from('lpb_pseo_entries').select('*').eq('plan_id', planId).order('created_at', { ascending: true });
  if (error) {
    console.error(`[pseo:auto-run] failed to fetch entries for plan ${planId}:`, error);
    return [];
  }
  return data || [];
}

// Dependencies are injectable (defaulting to the real Supabase-backed
// implementations) so the sequential/stop-on-failure/resume CONTROL FLOW
// itself is directly unit-testable without any Supabase/Claude/SerpAPI/
// network I/O — the same "injectable deps, real implementation by default"
// convention already used throughout this codebase's adapters (fetchImpl/
// pollImpl/sshClientFactory, server/pseo/publishers/*.js). Every production
// call site uses these defaults unchanged.
const defaultDeps = {
  fetchEntry: defaultFetchEntry,
  fetchLatestPlan: defaultFetchLatestPlan,
  fetchPlanEntries: defaultFetchPlanEntries,
  setEntryStatus,
  getContentForEntry,
  publishEntry,
  enrichEntry: enrichEntryWithNotes,
};

// THE single shared engine — strictly sequential, stop-on-first-failure.
// Used identically by a fresh run (every newly-inserted entry starts
// 'queued', so nothing is pre-filtered) and a resumed run (only the
// not-yet-successful entries are passed in, in their original order — see
// runResumeAutoRun() below). For each entry, in order:
//   generating -> getContentForEntry() -> generated -> publishing ->
//   publishEntry() -> live/committed (success, continue) or failed (STOP).
// The run stops the INSTANT any entry ends up 'failed' — every entry after
// it in the array is left completely untouched (not generated, not
// published, status unchanged). Already-'live'/'committed' entries are
// skipped without any Claude/publish spend, so calling this with a resumed
// entries array that still happens to include an already-finished page is
// harmless, not just theoretically safe.
//
// Never regenerates unnecessarily: getContentForEntry() is always called
// with regenerate:false, and its OWN existing behavior (unchanged here) is
// to reuse entry.generated_content when present — a page that failed AFTER
// reaching 'generated' costs zero further Claude/SerpAPI calls on retry or
// resume.
// Each page is published under the same per-page lock as a manual Publish and
// the publish queue (entryLocks.js), so they can never publish the same page
// at the same time. If a manual publish holds the page, the run waits for it,
// then re-reads the page (and skips it if that publish already finished it).
export async function processEntriesSequentially(args) {
  const held = { id: null };
  try {
    return await processEntriesHoldingLocks({ ...args, held });
  } finally {
    if (held.id) endEntryPublish(held.id);
  }
}

// `continueOnFailure` ("Automated pages" bulk runs only — see
// BULK_PLAN_STATUS): a page that fails is left 'failed' (retriable as usual)
// and the run moves on to the next page instead of stopping. A user Stop and
// "not enough credits" still stop the run, and so do MAX_CONSECUTIVE_FAILURES
// failures in a row — that means something bigger is broken (AI key,
// publishing target), and carrying on would only burn credits.
export const MAX_CONSECUTIVE_FAILURES = 3;

async function processEntriesHoldingLocks({ project, entries, logTag, deps = defaultDeps, held, continueOnFailure = false }) {
  // Tallied as the loop runs (not re-derived from `entries`, which is stale
  // the moment any status changes) so the final summary line can honestly
  // distinguish "confirmed live" from "committed but never confirmed live" —
  // see the FIX note on the final log line below for why this matters.
  let liveCount = 0;
  let committedCount = 0;
  let failedCount = 0;
  let consecutiveFailures = 0;
  // true → move on to the next page; false → stop the run here.
  const keepGoingAfterFailure = (progress) => {
    failedCount++;
    consecutiveFailures++;
    if (!continueOnFailure) return false;
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      console.log(`${logTag} [${progress}] ${consecutiveFailures} pages failed in a row — stopping the bulk run, something bigger is wrong`);
      return false;
    }
    console.log(`${logTag} [${progress}] page failed — bulk run continues with the next page`);
    return true;
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const progress = `${i + 1}/${entries.length}`;

    // Checked at the top of every iteration — the cleanest, zero-risk
    // cancellation checkpoint: nothing about this entry has been touched
    // yet, so it stays at whatever generation_status it already had, and no
    // extra write is needed here.
    if (isStopRequested(project.id)) {
      console.log(`${logTag} [${progress}] stop requested — halting before this page, ${entries.length - i} page(s) untouched`);
      return { stopped: true, stoppedAt: i, reason: 'user-stop' };
    }

    if (held.id) endEntryPublish(held.id);
    held.id = null;
    const waitedMs = await acquireEntryPublish(entry.id);
    held.id = entry.id;
    if (waitedMs) console.log(`${logTag} [${progress}] waited ${Math.round(waitedMs / 1000)}s for a manual publish of this page to finish`);

    const freshEntry = await deps.fetchEntry(entry.id);
    if (!freshEntry) {
      console.error(`${logTag} [${progress}] could not re-fetch entry — stopping run`);
      return { stopped: true, stoppedAt: i, reason: 'fetch-error' };
    }
    if (SUCCESS_STATUSES.has(freshEntry.generation_status)) {
      console.log(`${logTag} [${progress}] already "${freshEntry.generation_status}" — skipping, never regenerated/republished`);
      continue;
    }
    if (freshEntry.generation_status === 'publish_queued') {
      // Someone clicked Publish on it: the publish queue (publishQueue.js) owns it.
      console.log(`${logTag} [${progress}] waiting in the publish queue — left to the queue`);
      continue;
    }

    console.log(`${logTag} [${progress}] generating — keyword="${freshEntry.keyword}"`);
    await deps.setEntryStatus(freshEntry.id, 'generating');
    try {
      // Writes generated_content/page_blueprint onto the entry row (unless
      // it's already there, in which case this is a no-Claude-spend cache
      // hit) — this is exactly the checkpoint the "optional Preview" action
      // reads from (GET /api/pseo/preview/:entryId).
      // Automated pages (bulk/drip) keywords arrive without the planner's
      // topic / page type / SEO-GEO-AEO notes that "Create new pages"
      // keywords have; add them first so the page planner gets the same
      // input on both paths (bulkEntryNotes.js). Never throws.
      const entryToGenerate = continueOnFailure && deps.enrichEntry ? await deps.enrichEntry({ project, entry: freshEntry, logTag }) : freshEntry;
      await deps.getContentForEntry({ project, entry: entryToGenerate, regenerate: false, logTag });
      await deps.setEntryStatus(freshEntry.id, 'generated');
    } catch (err) {
      if (err?.stoppedByUser) {
        // A genuine Stop mid-generation (contentWriter.js's per-section/FAQ
        // loop checkpoints) — nothing usable was persisted (writePageContent
        // never returns partial content), so there's nothing to save beyond
        // the stop bookkeeping itself. 'generating' is left behind, but
        // never marked 'generated' or 'failed' — a later Continue/Resume
        // will call getContentForEntry() again, which correctly finds no
        // cached content and regenerates from scratch (the only safe option
        // once a Claude call chain was interrupted mid-way).
        console.log(`${logTag} [${progress}] stopped by user during generation`);
        await deps.setEntryStatus(freshEntry.id, 'stopped', null, { stopped_by_user: true, stopped_at_stage: 'generating' });
        return { stopped: true, stoppedAt: i, reason: 'user-stop' };
      }
      if (err?.code === 'insufficient_credits') {
        // Enforce mode only (shadow mode never refuses): this page could not
        // be started; nothing was generated or charged. Resume after credits
        // are added.
        console.log(`${logTag} [${progress}] not enough credits — run paused: ${err.message}`);
        await deps.setEntryStatus(freshEntry.id, 'failed', err.message);
        return { stopped: true, stoppedAt: i, reason: 'insufficient-credits' };
      }
      console.error(`${logTag} [${progress}] generation failed — stopping run, later pages will not be generated:`, err);
      await deps.setEntryStatus(freshEntry.id, 'failed', String(err.message || err));
      if (keepGoingAfterFailure(progress)) continue;
      return { stopped: true, stoppedAt: i, reason: continueOnFailure ? 'too-many-failures' : 'generation-failed', failedCount };
    }

    // A stop requested WHILE generation was running can also land here,
    // cleanly, right after generation finished successfully — the entry is
    // already at 'generated' (an existing status), so there's nothing extra
    // to write; a later Continue/Re-publish skips straight to publishing,
    // exactly as if the user had stopped it deliberately at this boundary.
    if (isStopRequested(project.id)) {
      console.log(`${logTag} [${progress}] stop requested after generation, before publishing — halting here`);
      return { stopped: true, stoppedAt: i, reason: 'user-stop' };
    }

    // Re-fetch so publishEntry() sees the generated_content/page_blueprint
    // getContentForEntry() just wrote (the in-memory `freshEntry` predates
    // that write).
    const entryForPublish = await deps.fetchEntry(freshEntry.id);
    if (!entryForPublish) {
      console.error(`${logTag} [${progress}] could not re-fetch entry after generation — stopping run`);
      await deps.setEntryStatus(freshEntry.id, 'failed', 'Could not re-fetch entry after generation');
      if (keepGoingAfterFailure(progress)) continue;
      return { stopped: true, stoppedAt: i, reason: continueOnFailure ? 'too-many-failures' : 'fetch-error-after-generate', failedCount };
    }

    console.log(`${logTag} [${progress}] publishing — keyword="${entryForPublish.keyword}"`);
    await deps.setEntryStatus(entryForPublish.id, 'publishing');
    try {
      const result = await deps.publishEntry({ project, entry: entryForPublish, regenerate: false, logTag });
      // result.live/result.committed are genuinely verified (see
      // publishEntry.js's publishToVerifiedTarget(), which independently
      // polls the real public URL before ever reporting `live: true`) — no
      // guess made here. A GitHub commit landing is NOT deployment success
      // (CLAUDE.md §16): `committed` (not `live`) is the correct, honest
      // terminal state whenever the commit succeeded but the page never
      // became reachable within the live-check's bounded timeout, and it
      // does NOT stop the run — only a genuine 'failed' does.
      // publishEntry() itself is now the sole writer of generation_status
      // for BOTH publish paths (publishToVerifiedTarget() AND, since the
      // Stop/verification-classification fix, publishPage()'s own internal
      // path too — see publishPage.js) — this block only needs to read back
      // what was already written, via `result`'s now-uniform live/
      // committed/stopped booleans, never assume a blind fallback. Checked
      // in this exact order: a user-requested stop first (never a failure,
      // never conflated with the ambiguous 'committed' timeout outcome or
      // silently overwritten with 'live'), then the two genuine outcomes.
      let finalStatus;
      let finalError = null;
      let stoppedDuringPublish = false;
      // FIX (root-cause investigation, i-29 "not found" report): live/
      // committed are NOT written here anymore — decidePublishVerificationOutcome()
      // (publishEntry.js) and publishPage.js's own internal stop/committed/
      // live branches already wrote generation_status/generation_error
      // directly to Supabase, with the FULL contextual message (publish
      // provider, expected URL, "timed out"/"failed", diagnostic prefix when
      // no deployment target is connected — see publishEntry.js's
      // decidePublishVerificationOutcome()). This block used to redundantly
      // call setEntryStatus() again right after, using only the bare
      // `result.verify?.detail` — silently discarding that richer, already-
      // persisted message and replacing it with a strictly worse one. This
      // is exactly what caused a real entry's generation_error to show only
      // "rendered page shows a not-found page (client-side routing did not
      // match this route)" instead of the full "Committed via <target> but
      // live verification timed out at <url>: ..." context that was
      // actually written moments earlier. Only the two outcomes NOT already
      // written by publishEntry()/publishPage() — no integration connected,
      // and an unrecognized result shape — still need their own write here.
      if (result.published === false) {
        // publishEntry()'s own "no connected integration at all" branch —
        // content was generated but there was truly nowhere to publish it.
        // This branch returns before ever touching Supabase, so this really
        // is the only writer for this outcome.
        finalStatus = 'failed';
        finalError = result.message || 'No publishing integration connected';
      } else if (result.stopped) {
        stoppedDuringPublish = true;
      } else if (result.live) {
        finalStatus = 'live';
        liveCount++;
      } else if (result.committed) {
        finalStatus = 'committed';
        committedCount++;
      } else {
        // Every real publish path (publishToVerifiedTarget() and
        // publishPage()) now always reports one of live/committed/stopped
        // explicitly — reaching here means an unrecognized/malformed result
        // shape. Treated as a failure rather than silently assumed live
        // (the previous behavior here was exactly the bug this fix closes,
        // per CLAUDE.md's own "never trust a success report alone"
        // principle) — never guess success from an absence of signal. No
        // earlier writer covers this shape, so it's written here.
        finalStatus = 'failed';
        finalError = 'Publish returned an unrecognized result shape (no live/committed/stopped field) — treating as a failure.';
      }

      if (stoppedDuringPublish) {
        // generation_status/stopped_by_user/stopped_at_stage were already
        // written by publishEntry()'s own publish path (publishEntry.js's
        // decidePublishVerificationOutcome() or publishPage.js's own stop
        // branch) — nothing further to write here.
        console.log(`${logTag} [${progress}] stopped by user during publishing/verification`);
        return { stopped: true, stoppedAt: i, reason: 'user-stop' };
      }

      if (finalStatus === 'live' || finalStatus === 'committed') {
        // Already durably written (with full context) by publishEntry()/
        // publishPage() above — this is a read-back for logging only, never
        // a second write. See the FIX comment above.
        console.log(`${logTag} [${progress}] result — status=${finalStatus} liveUrl=${result.liveUrl || '(none)'} (already recorded by the publish step)`);
      } else {
        await deps.setEntryStatus(entryForPublish.id, finalStatus, finalError);
        console.log(`${logTag} [${progress}] result — status=${finalStatus} liveUrl=${result.liveUrl || '(none)'}`);
      }

      if (finalStatus === 'failed') {
        if (keepGoingAfterFailure(progress)) continue;
        console.log(`${logTag} [${progress}] page failed — stopping run, later pages will not be generated or published`);
        return { stopped: true, stoppedAt: i, reason: continueOnFailure ? 'too-many-failures' : 'publish-failed', failedCount };
      }
      consecutiveFailures = 0;
    } catch (err) {
      if (err?.stoppedByUser) {
        console.log(`${logTag} [${progress}] stopped by user during publishing (forced content revision)`);
        await deps.setEntryStatus(entryForPublish.id, 'stopped', null, { stopped_by_user: true, stopped_at_stage: 'publishing' });
        return { stopped: true, stoppedAt: i, reason: 'user-stop' };
      }
      console.error(`${logTag} [${progress}] publish threw — stopping run, later pages will not be generated or published:`, err);
      await deps.setEntryStatus(entryForPublish.id, 'failed', String(err.message || err));
      if (keepGoingAfterFailure(progress)) continue;
      return { stopped: true, stoppedAt: i, reason: continueOnFailure ? 'too-many-failures' : 'publish-threw', failedCount };
    }
  }

  // FIX (live-testing finding): this used to unconditionally log "every page
  // reached a SUCCESSFUL terminal state" even when some pages only reached
  // 'committed' (publish succeeded, live verification never confirmed it —
  // publishEntry.js's decidePublishVerificationOutcome()) rather than 'live'.
  // 'committed' IS a legitimate terminal state (the run correctly did not
  // treat it as a failure or retry it), but "successful" overstated what
  // actually happened for those pages specifically — a page reported this
  // way is NOT necessarily reachable at its public URL. The summary now says
  // exactly what happened, never a blanket "successful".
  if (failedCount > 0) {
    console.log(`${logTag} bulk run finished with ${failedCount} failed page(s) — retry them from the run page`);
  }
  if (committedCount > 0) {
    console.log(
      `${logTag} complete — ${liveCount} page(s) confirmed live, ${committedCount} page(s) committed (publish succeeded, live verification did not confirm within the timeout) — see each entry's generation_error for the specific reason`
    );
  } else {
    console.log(`${logTag} complete — all ${liveCount} page(s) confirmed live`);
  }
  return { stopped: false, stoppedAt: -1, reason: 'complete', liveCount, committedCount, failedCount };
}

// Starts a FRESH sequential workflow for a project, fire-and-forget — NOT
// awaited by its caller (the POST /api/pseo/analyze-and-run route), same
// "register work and return immediately" pattern as startBuildPoll()
// (CLAUDE.md §7): the HTTP response goes back to the user right after this
// is called, and the actual generate/publish loop (which can take many
// minutes across several pages) runs independently afterward. Progress is
// polled via GET /api/pseo/auto-run-status/:projectId.
//
// Idempotency: if a run is already active for this project, this is a
// silent no-op — guards against a duplicate trigger (e.g. a double-submit)
// ever running two overlapping sequential publishes against the same
// project/repo at once.
// `wordCountTarget` (optional, word-count-selector feature) — an
// already-validated { min, max } object (pseoRoutes.js's POST
// /analyze-and-run validates it via wordCountTarget.js's
// validateWordCountTarget() before ever calling this), stored on every
// entry this run creates below. Omitted/null means every created entry
// keeps the original default behavior (contentWriter.js's pageType-based
// range) — same backward-compatible fallback as everywhere else this
// feature touches.
export function startAutoRun({ project, userId, pagesToGenerate, wordCountTarget }) {
  if (activeRuns.has(project.id)) {
    console.log(`[pseo:auto-run] projectId=${project.id} — a run is already active, ignoring duplicate start`);
    return;
  }
  // Clears any stop flag left over from a PREVIOUS run for this project —
  // without this, a fresh run started right after an earlier Stop would be
  // killed at its very first checkpoint before doing any work at all.
  clearStopRequest(project.id);
  activeRuns.add(project.id);
  runFreshAutoRun({ project, userId, pagesToGenerate, wordCountTarget })
    .catch((err) => {
      console.error(`[pseo:auto-run] projectId=${project.id} — unhandled error in run:`, err);
    })
    .finally(() => {
      activeRuns.delete(project.id);
    });
}

async function runFreshAutoRun({ project, userId, pagesToGenerate, wordCountTarget }) {
  const LOG = `[pseo:auto-run:${project.id}]`;
  console.log(`${LOG} starting — pagesToGenerate=${pagesToGenerate}`);

  // --- Determine PSEO strategy/pages: generate ONE plan, capped to the
  // requested page count, reusing the exact same planning pipeline
  // (readSiteProfile -> Content Gap Analysis -> generatePlan) that
  // POST /api/pseo/plans already uses (CLAUDE.md §14) — no duplicated logic.
  const { data: latestPlan } = await supabase
    .from('lpb_pseo_plans')
    .select('month_index')
    .eq('project_id', project.id)
    .order('month_index', { ascending: false })
    .limit(1)
    .maybeSingle();
  const monthIndex = (latestPlan?.month_index || 0) + 1;

  const { data: priorEntries } = await supabase.from('lpb_pseo_entries').select('keyword, topic').eq('project_id', project.id);
  const existingKeywords = (priorEntries || []).map((e) => e.keyword).filter(Boolean);

  let siteProfile = null;
  let gapAnalysis = null;
  try {
    siteProfile = await readSiteProfile(project);
    gapAnalysis = await analyzeContentGaps({ project, siteProfile, existingEntries: priorEntries || [] });
  } catch (err) {
    console.error(`${LOG} site read / gap analysis failed unexpectedly — continuing without it:`, err);
  }

  let planEntries;
  try {
    console.log(`${LOG} generating plan — monthIndex=${monthIndex}`);
    planEntries = await generatePlan(
      {
        company_name: project.company_name,
        live_url: project.live_url,
        company_data: null,
        scraped_text: siteProfile?.externalContentText || null,
      },
      monthIndex,
      existingKeywords,
      gapAnalysis,
      null,
      null,
      buildAiConfig(project)
    );
  } catch (err) {
    console.error(`${LOG} generatePlan failed — aborting run:`, err);
    return;
  }

  // pagesToGenerate is already clamped to [1, 20] by the route
  // (pseoRoutes.js's POST /analyze-and-run) before it ever reaches here —
  // Math.max(1, ...) below is just a second, defensive floor, not a second
  // place the cap is enforced.
  planEntries = (planEntries || []).slice(0, Math.max(1, pagesToGenerate));
  if (!planEntries.length) {
    console.error(`${LOG} planner returned zero entries — nothing to generate, aborting run`);
    return;
  }

  const { data: plan, error: planError } = await supabase
    .from('lpb_pseo_plans')
    .insert({ project_id: project.id, user_id: userId, month_index: monthIndex, status: 'active' })
    .select()
    .single();
  if (planError) {
    console.error(`${LOG} failed to insert plan — aborting run:`, planError);
    return;
  }

  const { data: insertedEntries, error: entriesError } = await supabase
    .from('lpb_pseo_entries')
    .insert(
      planEntries.map((entry) => ({
        plan_id: plan.id,
        project_id: project.id,
        user_id: userId,
        keyword: entry.keyword,
        topic: entry.topic,
        page_type: entry.page_type,
        seo_notes: entry.seo_notes,
        geo_notes: entry.geo_notes,
        aeo_notes: entry.aeo_notes,
        status: 'approved',
        generation_status: 'queued',
        word_count_target: wordCountTarget || null,
      }))
    )
    .select();
  if (entriesError) {
    console.error(`${LOG} failed to insert entries — aborting run:`, entriesError);
    return;
  }
  console.log(`${LOG} plan+entries created — planId=${plan.id} pages=${insertedEntries.length}`);

  await processEntriesSequentially({ project, entries: insertedEntries, logTag: LOG });
}

// Starts a RESUMED run — for continuing an INTERRUPTED sequential run (most
// commonly a whole-process restart mid-run; a single page's own failure
// already stops the run cleanly on its own via processEntriesSequentially()
// above, so resume is never needed just because one page failed — the user
// fixes/retries that one page, e.g. via POST /publish, and the run stays
// stopped there until Resume is explicitly clicked). Same fire-and-forget +
// activeRuns guard shape as startAutoRun() — returns synchronously so the
// route can tell the caller whether a run was actually (re)started.
export function startResumeRun({ project, deps = defaultDeps }) {
  if (activeRuns.has(project.id)) {
    console.log(`[pseo:auto-run] projectId=${project.id} — a run is already active, ignoring duplicate resume`);
    return { started: false, reason: 'already-running' };
  }
  // Same reasoning as startAutoRun() above — a Resume click is exactly the
  // moment a stale stop flag (from whichever run was stopped before) must be
  // cleared, or this resumed run would halt at its first checkpoint too.
  clearStopRequest(project.id);
  activeRuns.add(project.id);
  runResumeAutoRun({ project, deps })
    .catch((err) => {
      console.error(`[pseo:auto-run] projectId=${project.id} — unhandled error in resumed run:`, err);
    })
    .finally(() => {
      activeRuns.delete(project.id);
    });
  return { started: true };
}

// Runs a given list of pages (a daily drip batch, dripCampaigns.js) through
// the same sequential engine, under the same one-run-per-project guard, and
// waits for it to finish. Failed pages are skipped like a bulk run. Returns
// { started: false } when another run is already active for the project.
export async function runEntriesExclusive({ project, entries, logTag, continueOnFailure = true, deps = defaultDeps }) {
  if (activeRuns.has(project.id)) return { started: false, reason: 'already-running' };
  clearStopRequest(project.id);
  activeRuns.add(project.id);
  try {
    const result = await processEntriesSequentially({ project, entries, logTag, deps, continueOnFailure });
    return { started: true, ...result };
  } finally {
    activeRuns.delete(project.id);
  }
}

// Resumes from the FIRST entry (in original creation order) that has not
// already reached a successful terminal state — never restarts from page 1,
// never regenerates or republishes an already-'live'/'committed' page.
// Reuses the exact same sequential/stop-on-failure engine a fresh run uses,
// so a page that resumes and then fails still stops the run in exactly the
// same way. Only ever looks at the project's LATEST plan — the same plan
// scope GET /auto-run-status/:projectId and a fresh run both already use.
export async function runResumeAutoRun({ project, deps = defaultDeps }) {
  const LOG = `[pseo:auto-run:${project.id}]`;
  console.log(`${LOG} resuming`);

  const latestPlan = await deps.fetchLatestPlan(project.id);
  if (!latestPlan) {
    console.log(`${LOG} resume: no plan found for this project — nothing to resume`);
    return { resumed: false, reason: 'no-plan' };
  }

  const allEntries = await deps.fetchPlanEntries(latestPlan.id);
  // Daily drip pages (dripCampaigns.js) that are waiting for a later day, or
  // whose campaign was cancelled, are never started by a Resume: only the
  // drip campaign releases them, a day's batch at a time.
  const pending = allEntries.filter((e) => !SUCCESS_STATUSES.has(e.generation_status) && !NOT_FOR_RESUME_STATUSES.has(e.generation_status));
  if (!pending.length) {
    console.log(`${LOG} resume: nothing to do — every page already reached a successful terminal state`);
    return { resumed: false, reason: 'nothing-pending' };
  }

  // Plans created by "Automated pages" keep going past a failed page — on a
  // fresh start and on every later Resume, since the flag lives on the plan.
  const continueOnFailure = latestPlan.status === BULK_PLAN_STATUS;
  console.log(`${LOG} resume: processing ${pending.length} pending page(s) of ${allEntries.length} total${continueOnFailure ? ' (bulk: failed pages are skipped)' : ''}`);
  const result = await processEntriesSequentially({ project, entries: pending, logTag: LOG, deps, continueOnFailure });
  return { resumed: true, ...result };
}
