import { supabase } from '../lib/supabase.js';
import { publishEntry } from './publishEntry.js';
import { withGenerationOptions, loadPlanGenerationOptions } from './generationOptions.js';
import { acquireEntryPublish, endEntryPublish, isEntryPublishing } from './entryLocks.js';

// Publish queue: one queue per site (project). A Publish / Re-publish click
// is accepted straight away and the page waits its turn as
// generation_status 'publish_queued' ("In queue" in the UI), instead of the
// browser holding one long request open (up to ~15 min) and the user getting
// "already has a publish in progress" when they click again.
//
// - Order: first clicked, first published, per site.
// - A few pages of one site run at once (PER_SITE_CONCURRENCY): their commits
//   are serialized by the repo lock (publishPage.js) and their site rebuilds
//   are merged into one by deployPath.js's coalesceRebuild(), so 10 clicks
//   mean about 1-2 rebuilds instead of 10.
// - Saved in the database: 'publish_queued' rows are picked up again after a
//   server restart (resumePublishQueue(), called at boot).
// - Clicking a page that is already queued or publishing is not an error: it
//   just reports where the page is.

const LOG = '[pseo:publish-queue]';
export const QUEUED_STATUS = 'publish_queued';
export const PER_SITE_CONCURRENCY = Math.max(1, Number(process.env.PSEO_PUBLISH_CONCURRENCY_PER_SITE) || 3);

const queues = new Map(); // projectId -> { waiting: [job], running: Map(entryId -> job) }

function queueFor(projectId) {
  let q = queues.get(projectId);
  if (!q) {
    q = { waiting: [], running: new Map() };
    queues.set(projectId, q);
  }
  return q;
}

const defaultDeps = {
  setStatus: async (entryId, fields) => {
    const { error } = await supabase.from('lpb_pseo_entries').update(fields).eq('id', entryId);
    if (error) console.error(`${LOG} saving status for ${entryId} failed:`, error);
  },
  loadProject: async (projectId, userId) => {
    const { data } = await supabase.from('lpb_projects').select('*').eq('id', projectId).eq('user_id', userId).single();
    return data || null;
  },
  loadEntry: async (entryId, projectId, userId) => {
    const { data } = await supabase.from('lpb_pseo_entries').select('*').eq('id', entryId).eq('project_id', projectId).eq('user_id', userId).single();
    return data || null;
  },
  loadPlanOptions: loadPlanGenerationOptions,
  publishEntry,
  acquireEntryPublish,
  endEntryPublish,
};
let deps = defaultDeps;

// Tests only.
export function _setDepsForTest(overrides) {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
  if (!overrides) queues.clear();
}

// Where a page is: { state: 'running' } or { state: 'queued', position }
// (1 = next), or null when it is not in the queue.
export function queueState(projectId, entryId) {
  const q = queues.get(projectId);
  if (!q) return null;
  if (q.running.has(entryId)) return { state: 'running' };
  const index = q.waiting.findIndex((job) => job.entryId === entryId);
  return index === -1 ? null : { state: 'queued', position: index + 1 };
}

// { entryId: position } for every waiting page of a project, for the status
// endpoint the UI polls.
export function publishQueuePositions(projectId) {
  const q = queues.get(projectId);
  const positions = {};
  q?.waiting.forEach((job, i) => {
    positions[job.entryId] = i + 1;
  });
  return positions;
}

// Adds a page to its site's queue. Returns { accepted, alreadyQueued, state }.
// `persist: false` is for restart recovery (the row already says queued).
export async function enqueuePublish({ projectId, entryId, userId, regenerate = false, persist = true }) {
  const existing = queueState(projectId, entryId);
  if (existing) return { accepted: true, alreadyQueued: true, state: existing };

  const q = queueFor(projectId);
  q.waiting.push({ projectId, entryId, userId, regenerate: Boolean(regenerate), queuedAt: Date.now() });
  if (persist) await deps.setStatus(entryId, { generation_status: QUEUED_STATUS, generation_error: null });
  const state = queueState(projectId, entryId);
  console.log(`${LOG} queued — projectId=${projectId} entryId=${entryId} position=${state?.position ?? 'running'}${isEntryPublishing(entryId) ? ' (waits for the publish already running on this page)' : ''}`);
  pump(projectId);
  return { accepted: true, alreadyQueued: false, state: queueState(projectId, entryId) || state };
}

function pump(projectId) {
  const q = queues.get(projectId);
  if (!q) return;
  while (q.running.size < PER_SITE_CONCURRENCY && q.waiting.length) {
    const job = q.waiting.shift();
    q.running.set(job.entryId, job);
    runJob(job)
      .catch((err) => console.error(`${LOG} unexpected error — entryId=${job.entryId}:`, err))
      .finally(() => {
        q.running.delete(job.entryId);
        if (!q.running.size && !q.waiting.length) queues.delete(projectId);
        else pump(projectId);
      });
  }
}

// One page: same work as the old synchronous POST /publish, but the result is
// only written to the page row (the UI polls it), never returned to a browser.
async function runJob(job) {
  const { projectId, entryId, userId, regenerate } = job;
  // Waits if an auto-run or a re-render is publishing this page right now.
  await deps.acquireEntryPublish(entryId);
  try {
    const project = await deps.loadProject(projectId, userId);
    const entry = project ? await deps.loadEntry(entryId, projectId, userId) : null;
    if (!project || !entry) {
      console.warn(`${LOG} skipped — project or page no longer exists — entryId=${entryId}`);
      if (project) await deps.setStatus(entryId, { generation_status: 'failed', generation_error: 'This page could not be found when its turn in the queue came.' });
      return;
    }
    if (entry.generation_status === 'deleted') return;

    const hasContent = Boolean(entry.generated_content) && !regenerate;
    await deps.setStatus(entryId, { generation_status: hasContent ? 'publishing' : 'generating', generation_error: null });
    console.log(`${LOG} publishing — projectId=${projectId} entryId=${entryId} keyword="${entry.keyword}"`);

    try {
      // A page of an "Automated pages" batch keeps that batch's model + preferences.
      const runProject = withGenerationOptions(project, await deps.loadPlanOptions(entry.plan_id));
      const result = await deps.publishEntry({ project: runProject, entry, regenerate, logTag: '[pseo:publish]' });
      // publishEntry() already wrote live / committed / verification_failed /
      // stopped / failed. Only "nowhere to publish" is left for us to write.
      if (result?.published === false) {
        await deps.setStatus(entryId, { generation_status: 'failed', generation_error: result.message || 'No publishing connection is set up for this site.' });
      }
      console.log(`${LOG} done — entryId=${entryId} live=${Boolean(result?.live)} committed=${Boolean(result?.committed)}`);
    } catch (err) {
      // A thrown error used to reach the browser as a 502 and leave the row at
      // its old status. Now the row says what went wrong.
      console.error(`${LOG} failed — entryId=${entryId}:`, err);
      await deps.setStatus(entryId, { generation_status: 'failed', generation_error: String(err?.message || err) });
    }
  } finally {
    deps.endEntryPublish(entryId);
  }
}

// Boot: re-queue pages that were waiting when the server stopped, oldest
// first. Pages that were mid-publish are handled by
// resumeInterruptedAutoRuns() (marked failed, retriable), as before.
export async function resumePublishQueue() {
  const { data, error } = await supabase
    .from('lpb_pseo_entries')
    .select('id, project_id, user_id, created_at')
    .eq('generation_status', QUEUED_STATUS)
    .order('created_at', { ascending: true });
  if (error) {
    console.error(`${LOG} restart recovery lookup failed:`, error);
    return;
  }
  if (!data?.length) return;
  console.log(`${LOG} restart recovery — re-queuing ${data.length} page(s) that were waiting to publish`);
  for (const row of data) {
    await enqueuePublish({ projectId: row.project_id, entryId: row.id, userId: row.user_id, persist: false });
  }
}
