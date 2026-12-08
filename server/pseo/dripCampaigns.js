import { supabase } from '../lib/supabase.js';
import { withGenerationOptions } from './generationOptions.js';
import { runEntriesExclusive, isAutoRunActive, DRIP_WAITING_STATUS, DRIP_CANCELLED_STATUS } from './autoRunner.js';
import { checkBatchCredits } from '../billing/creditCharge.js';
import { requestStop } from './runCancellation.js';

// Daily drip publishing: a keyword list (up to MAX_DRIP_KEYWORDS) is saved
// once as a plan, every page waiting at generation_status 'drip_waiting',
// and each day the next `pages_per_day` of them are released and run through
// the normal sequential engine (autoRunner.js), skipping failed pages like an
// "Automated pages" bulk run.
//
// Everything lives in the database (lpb_pseo_drip_campaigns + the entries),
// so a pm2 restart or a deploy only delays a batch:
//   - waiting pages are 'drip_waiting', which the boot sweep
//     (resumeInterruptedAutoRuns) never touches;
//   - a batch cut off by a restart is left as 'failed' with the boot sweep's
//     "Interrupted by a server restart" message; the next tick runs those
//     pages again (isBatchRunnable below), then the rest of the batch.
//
// A day counts as used as soon as its batch is released (last_run_date), so
// a restart never releases a second batch the same day.
//
// The timer (server/index.js) only runs with PSEO_DRIP_ENABLED=true, like
// the older scheduler: the local backend shares the production database, so
// a dev server must never pick up real campaigns on its own.

const LOG = '[pseo:drip]';

export const MAX_DRIP_KEYWORDS = 1000;
export const MAX_PAGES_PER_DAY = 50;
export const DEFAULT_PUBLISH_HOUR = 9;
export const DRIP_TICK_MS = Number(process.env.PSEO_DRIP_INTERVAL_MS) || 15 * 60 * 1000;
export const DRIP_ENABLED = process.env.PSEO_DRIP_ENABLED === 'true';

export const CAMPAIGN_STATUS = { active: 'active', paused: 'paused', cancelled: 'cancelled', completed: 'completed' };

const SUCCESS_STATUSES = new Set(['live', 'committed', 'verification_failed']);
const NEVER_RUN_STATUSES = new Set([DRIP_WAITING_STATUS, DRIP_CANCELLED_STATUS, 'deleted', 'publish_queued']);
const INTERRUPTED_PREFIX = 'Interrupted by a server restart';

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in dripCampaigns.test.js)
// ---------------------------------------------------------------------------

export function isValidTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// { hour, dateStr: 'YYYY-MM-DD' } in an IANA timezone (UTC if missing/invalid).
export function localHourAndDate(timezone, now = new Date()) {
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  let hour = parseInt(map.hour, 10);
  if (hour === 24) hour = 0;
  return { hour, dateStr: `${map.year}-${map.month}-${map.day}` };
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// A released page the campaign should (still) run: not done, not waiting,
// not in the publish queue, and not a genuine failure (those wait for the
// user's Retry). A page failed by a restart is run again.
export function isBatchRunnable(entry) {
  const s = entry.generation_status;
  if (SUCCESS_STATUSES.has(s) || NEVER_RUN_STATUSES.has(s)) return false;
  if (s === 'failed') return String(entry.generation_error || '').startsWith(INTERRUPTED_PREFIX);
  return true;
}

// Validates the campaign settings from a request body.
// → { ok, error } | { ok, value: { pagesPerDay, publishHour, timezone } }
export function validateDripSettings({ pagesPerDay, publishHour, timezone } = {}, { partial = false } = {}) {
  const value = {};
  if (pagesPerDay !== undefined || !partial) {
    const n = Number(pagesPerDay);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PAGES_PER_DAY) return { ok: false, error: `Pages per day must be a whole number from 1 to ${MAX_PAGES_PER_DAY}.` };
    value.pagesPerDay = n;
  }
  if (publishHour !== undefined || !partial) {
    const h = publishHour === undefined || publishHour === null || publishHour === '' ? DEFAULT_PUBLISH_HOUR : Number(publishHour);
    if (!Number.isInteger(h) || h < 0 || h > 23) return { ok: false, error: 'Publish time must be an hour from 0 to 23.' };
    value.publishHour = h;
  }
  if (timezone !== undefined || !partial) {
    const tz = timezone || 'UTC';
    if (!isValidTimezone(tz)) return { ok: false, error: `Unknown timezone "${String(tz).slice(0, 60)}".` };
    value.timezone = tz;
  }
  return { ok: true, value };
}

// When a new campaign starts without "first batch now": the first batch runs
// at the next publish hour, so if today's has already passed, today counts as
// used. → last_run_date to store (or null).
export function initialLastRunDate({ publishHour, timezone, startNow, now = new Date() }) {
  if (startNow) return null;
  const { hour, dateStr } = localHourAndDate(timezone, now);
  return hour >= publishHour ? dateStr : null;
}

// Decides what one tick does for one campaign. Pure.
// → { action: 'skip', reason } | { action: 'run', entries } |
//   { action: 'release', entries, today } | { action: 'complete' }
export function planTick({ campaign, entries, now = new Date(), force = false }) {
  if (campaign.status !== CAMPAIGN_STATUS.active) return { action: 'skip', reason: `campaign is ${campaign.status}` };
  const runnable = entries.filter(isBatchRunnable);
  if (runnable.length) return { action: 'run', entries: runnable };
  const waiting = entries.filter((e) => e.generation_status === DRIP_WAITING_STATUS);
  if (!waiting.length) return { action: 'complete' };
  const { hour, dateStr } = localHourAndDate(campaign.timezone, now);
  if (!force) {
    if (campaign.last_run_date === dateStr) return { action: 'skip', reason: `already released today's batch (${dateStr})` };
    if (hour < (campaign.publish_hour ?? DEFAULT_PUBLISH_HOUR)) return { action: 'skip', reason: `not due yet (hour ${hour} < ${campaign.publish_hour})` };
  }
  const perDay = Math.max(1, Number(campaign.pages_per_day) || 1);
  return { action: 'release', entries: waiting.slice(0, perDay), today: dateStr };
}

// What the campaign card shows. Pure.
export function summarizeCampaign({ campaign, entries, running = false, now = new Date() }) {
  const counts = { total: 0, published: 0, failed: 0, waiting: 0, cancelled: 0, inProgress: 0 };
  for (const e of entries) {
    const s = e.generation_status;
    if (s === 'deleted') continue;
    counts.total++;
    if (SUCCESS_STATUSES.has(s)) counts.published++;
    else if (s === DRIP_WAITING_STATUS) counts.waiting++;
    else if (s === DRIP_CANCELLED_STATUS) counts.cancelled++;
    else if (s === 'failed' && !isBatchRunnable(e)) counts.failed++;
    else counts.inProgress++;
  }
  const perDay = Math.max(1, Number(campaign.pages_per_day) || 1);
  const day = campaign.batches_started || 0;
  const totalDays = day + Math.ceil(counts.waiting / perDay);

  let nextBatch = null;
  if (campaign.status === CAMPAIGN_STATUS.active && counts.waiting > 0) {
    const { hour, dateStr } = localHourAndDate(campaign.timezone, now);
    const publishHour = campaign.publish_hour ?? DEFAULT_PUBLISH_HOUR;
    const today = campaign.last_run_date !== dateStr;
    // Today's slot is still to come, or overdue and waiting for the next tick.
    const date = today ? dateStr : addDays(dateStr, 1);
    nextBatch = { date, hour: publishHour, timezone: campaign.timezone, dueNow: today && hour >= publishHour, pages: Math.min(perDay, counts.waiting) };
  }
  return {
    id: campaign.id,
    projectId: campaign.project_id,
    planId: campaign.plan_id,
    status: campaign.status,
    pauseReason: campaign.pause_reason || null,
    pagesPerDay: perDay,
    publishHour: campaign.publish_hour ?? DEFAULT_PUBLISH_HOUR,
    timezone: campaign.timezone,
    createdAt: campaign.created_at,
    lastBatchAt: campaign.last_batch_at || null,
    day,
    totalDays,
    counts,
    running,
    nextBatch,
  };
}

// ---------------------------------------------------------------------------
// Database access (injectable for tests)
// ---------------------------------------------------------------------------

const TABLE = 'lpb_pseo_drip_campaigns';

async function fetchActiveCampaigns() {
  const { data, error } = await supabase.from(TABLE).select('*').eq('status', CAMPAIGN_STATUS.active);
  if (error) throw new Error(error.message);
  return data || [];
}

async function fetchCampaign(id) {
  const { data, error } = await supabase.from(TABLE).select('*').eq('id', id).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function updateCampaign(id, fields) {
  const { error } = await supabase.from(TABLE).update({ ...fields, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) console.error(`${LOG} campaign ${id} update failed:`, error);
}

async function fetchPlanEntries(planId) {
  const rows = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('lpb_pseo_entries')
      .select('*')
      .eq('plan_id', planId)
      .order('created_at', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

async function releaseEntries(ids) {
  // Only pages still waiting move: a page the user deleted meanwhile stays put.
  const { error } = await supabase
    .from('lpb_pseo_entries')
    .update({ status: 'approved', generation_status: 'queued', generation_error: null })
    .in('id', ids)
    .eq('generation_status', DRIP_WAITING_STATUS);
  if (error) throw new Error(error.message);
}

async function cancelWaitingEntries(planId) {
  const { error } = await supabase
    .from('lpb_pseo_entries')
    .update({ generation_status: DRIP_CANCELLED_STATUS })
    .eq('plan_id', planId)
    .eq('generation_status', DRIP_WAITING_STATUS);
  if (error) throw new Error(error.message);
}

async function fetchProject(id) {
  const { data, error } = await supabase.from('lpb_projects').select('*').eq('id', id).single();
  if (error) throw new Error(error.message);
  return data;
}

export const defaultDeps = {
  fetchActiveCampaigns,
  fetchCampaign,
  updateCampaign,
  fetchPlanEntries,
  releaseEntries,
  cancelWaitingEntries,
  fetchProject,
  checkBatchCredits,
  isAutoRunActive,
  runEntries: runEntriesExclusive,
  requestStop,
  now: () => new Date(),
};

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

const runningCampaigns = new Set(); // campaign ids with a batch running in this process

export function isCampaignRunning(id) {
  return runningCampaigns.has(id);
}

function pauseReasonFor(result) {
  if (result.reason === 'user-stop') return 'Stopped by you. Click Resume to carry on.';
  if (result.reason === 'insufficient-credits') return 'Paused: not enough credits. Add credits, then click Resume.';
  if (result.reason === 'too-many-failures') return 'Paused: several pages failed in a row. Check the AI settings and the publishing connection, then click Resume.';
  return null;
}

async function runBatch({ campaign, project, entries, deps, logTag }) {
  const result = await deps.runEntries({ project, entries, logTag, continueOnFailure: true });
  if (!result.started) {
    console.log(`${logTag} another run is active for this project — batch left for the next tick`);
    return result;
  }
  const reason = pauseReasonFor(result);
  const fresh = await deps.fetchCampaign(campaign.id);
  if (reason && fresh?.status === CAMPAIGN_STATUS.active) {
    console.log(`${logTag} batch ended with "${result.reason}" — pausing the campaign`);
    await deps.updateCampaign(campaign.id, { status: CAMPAIGN_STATUS.paused, pause_reason: reason });
    return result;
  }
  console.log(`${logTag} batch finished — ${result.liveCount ?? 0} live, ${result.committedCount ?? 0} committed, ${result.failedCount ?? 0} failed (reason=${result.reason})`);
  if (fresh?.status === CAMPAIGN_STATUS.active) {
    const after = await deps.fetchPlanEntries(campaign.plan_id);
    if (!after.some(isBatchRunnable) && !after.some((e) => e.generation_status === DRIP_WAITING_STATUS)) {
      await deps.updateCampaign(campaign.id, { status: CAMPAIGN_STATUS.completed, completed_at: deps.now().toISOString() });
      console.log(`${logTag} every keyword is done — campaign completed`);
    }
  }
  return result;
}

// One tick for one campaign. `wait: false` (the timer) starts a batch in the
// background and returns; `wait: true` (tests) waits for it.
// → { action, reason?, pages? }
export async function tickCampaign(campaign, { force = false, wait = false, deps = defaultDeps } = {}) {
  const logTag = `${LOG}[${campaign.id}]`;
  if (runningCampaigns.has(campaign.id)) return { action: 'skip', reason: 'a batch is already running' };
  if (deps.isAutoRunActive(campaign.project_id)) return { action: 'skip', reason: 'another run is active for this project' };

  runningCampaigns.add(campaign.id);
  let handedOff = false;
  try {
    const entries = await deps.fetchPlanEntries(campaign.plan_id);
    const plan = planTick({ campaign, entries, now: deps.now(), force });

    if (plan.action === 'skip') return plan;
    if (plan.action === 'complete') {
      await deps.updateCampaign(campaign.id, { status: CAMPAIGN_STATUS.completed, completed_at: deps.now().toISOString() });
      console.log(`${logTag} nothing left to release — campaign completed`);
      return plan;
    }

    // The model + preferences snapshotted when the campaign started.
    const project = withGenerationOptions(await deps.fetchProject(campaign.project_id), campaign.generation_options);
    let toRun = plan.entries;

    if (plan.action === 'release') {
      const credit = await deps.checkBatchCredits({ project, pages: plan.entries.length });
      if (!credit.ok) {
        const reason = `Paused: not enough credits for today's ${plan.entries.length} page(s) (${credit.needed} needed, ${credit.available} available). Add credits, then click Resume.`;
        await deps.updateCampaign(campaign.id, { status: CAMPAIGN_STATUS.paused, pause_reason: reason });
        console.log(`${logTag} ${reason}`);
        return { action: 'skip', reason: 'insufficient-credits' };
      }
      if (credit.needed != null && !credit.fits) {
        console.log(`${logTag} credits — shadow: today's ${plan.entries.length} page(s) need ${credit.needed}, ${credit.available} available (would be refused)`);
      }
      const ids = plan.entries.map((e) => e.id);
      await deps.releaseEntries(ids);
      await deps.updateCampaign(campaign.id, {
        last_run_date: plan.today,
        batches_started: (campaign.batches_started || 0) + 1,
        last_batch_at: deps.now().toISOString(),
      });
      // Fresh rows: they just moved to 'queued'.
      toRun = plan.entries.map((e) => ({ ...e, status: 'approved', generation_status: 'queued', generation_error: null }));
      console.log(`${logTag} day ${(campaign.batches_started || 0) + 1}: released ${ids.length} page(s)`);
    } else {
      console.log(`${logTag} running ${toRun.length} released page(s) not finished yet`);
    }

    const promise = runBatch({ campaign, project, entries: toRun, deps, logTag })
      .catch((err) => console.error(`${logTag} batch crashed:`, err))
      .finally(() => runningCampaigns.delete(campaign.id));
    handedOff = true;
    if (wait) await promise;
    return { action: plan.action, pages: toRun.length };
  } finally {
    if (!handedOff) runningCampaigns.delete(campaign.id);
  }
}

// The timer's sweep: every active campaign, one after another (each batch
// itself runs in the background). Never throws.
export async function runDripTick({ deps = defaultDeps } = {}) {
  let campaigns;
  try {
    campaigns = await deps.fetchActiveCampaigns();
  } catch (err) {
    console.error(`${LOG} could not load campaigns — skipping this tick:`, err.message);
    return;
  }
  for (const campaign of campaigns) {
    try {
      const r = await tickCampaign(campaign, { deps });
      if (r.action !== 'skip') console.log(`${LOG}[${campaign.id}] tick → ${r.action}${r.pages ? ` (${r.pages} page(s))` : ''}`);
    } catch (err) {
      console.error(`${LOG}[${campaign.id}] tick failed:`, err);
    }
  }
}

// ---------------------------------------------------------------------------
// User actions (bulkRoutes.js)
// ---------------------------------------------------------------------------

export async function pauseCampaign(campaign, { deps = defaultDeps } = {}) {
  if (campaign.status !== CAMPAIGN_STATUS.active) return { ok: false, error: `This campaign is ${campaign.status}.` };
  await deps.updateCampaign(campaign.id, { status: CAMPAIGN_STATUS.paused, pause_reason: 'Paused by you.' });
  // The page being made right now stops at its next checkpoint ('stopped');
  // Resume carries on from it.
  if (runningCampaigns.has(campaign.id)) deps.requestStop(campaign.project_id);
  return { ok: true };
}

export async function resumeCampaign(campaign, { deps = defaultDeps } = {}) {
  if (campaign.status !== CAMPAIGN_STATUS.paused) return { ok: false, error: `This campaign is ${campaign.status}.` };
  await deps.updateCampaign(campaign.id, { status: CAMPAIGN_STATUS.active, pause_reason: null });
  // Finish any released pages straight away; a new day's batch still waits
  // for its publish hour.
  const r = await tickCampaign({ ...campaign, status: CAMPAIGN_STATUS.active }, { deps });
  return { ok: true, tick: r };
}

export async function cancelCampaign(campaign, { deps = defaultDeps } = {}) {
  if (campaign.status === CAMPAIGN_STATUS.cancelled || campaign.status === CAMPAIGN_STATUS.completed) return { ok: false, error: `This campaign is already ${campaign.status}.` };
  await deps.updateCampaign(campaign.id, { status: CAMPAIGN_STATUS.cancelled, pause_reason: null, cancelled_at: deps.now().toISOString() });
  if (runningCampaigns.has(campaign.id)) deps.requestStop(campaign.project_id);
  await deps.cancelWaitingEntries(campaign.plan_id);
  return { ok: true };
}

export async function runCampaignNow(campaign, { deps = defaultDeps } = {}) {
  if (campaign.status !== CAMPAIGN_STATUS.active) return { ok: false, error: `This campaign is ${campaign.status}. Resume it first.` };
  const r = await tickCampaign(campaign, { force: true, deps });
  if (r.action === 'skip') return { ok: false, error: r.reason === 'insufficient-credits' ? 'Not enough credits for the next batch.' : `Could not start: ${r.reason}.` };
  return { ok: true, tick: r };
}
