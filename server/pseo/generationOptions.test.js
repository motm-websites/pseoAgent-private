import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotGenerationOptions, withGenerationOptions, saveGenerationOptions } from './generationOptions.js';
import { runResumeAutoRun } from './autoRunner.js';
import { tickCampaign } from './dripCampaigns.js';
import { enqueuePublish, _setDepsForTest } from './publishQueue.js';

const PROJECT = {
  id: 'p1',
  company_name: 'Acme',
  ai_provider: 'openai',
  ai_model: 'gpt-6.1-terra',
  content_preferences: { images: { mode: 'none' }, toc: { placement: 'default' } },
};
const SNAPSHOT = {
  ai_provider: 'claude',
  ai_model: 'claude-sonnet-4-6',
  content_preferences: { images: { mode: 'custom', count: 2 }, toc: { placement: 'left' }, cta: { mode: 'interactive' }, wordCountTarget: { min: 1500, max: 2000 } },
};

test('snapshot = the project\'s model + Content Preferences; nothing else', () => {
  assert.deepEqual(snapshotGenerationOptions(PROJECT), { ai_provider: 'openai', ai_model: 'gpt-6.1-terra', content_preferences: PROJECT.content_preferences });
  assert.deepEqual(snapshotGenerationOptions({ id: 'x' }), { ai_provider: null, ai_model: null, content_preferences: null });
});

test('overlay: a snapshot wins over the project\'s current settings; no snapshot leaves the project as it is', () => {
  const run = withGenerationOptions(PROJECT, SNAPSHOT);
  assert.equal(run.id, 'p1');
  assert.equal(run.company_name, 'Acme');
  assert.equal(run.ai_model, 'claude-sonnet-4-6');
  assert.deepEqual(run.content_preferences, SNAPSHOT.content_preferences);
  assert.equal(PROJECT.ai_model, 'gpt-6.1-terra', 'the project object is not changed');
  assert.equal(withGenerationOptions(PROJECT, null), PROJECT);
  assert.equal(withGenerationOptions(PROJECT, undefined), PROJECT);
});

test('saving the snapshot on a database without the column logs and carries on', async () => {
  const db = { from: () => ({ update: () => ({ eq: async () => ({ error: { code: 'PGRST204', message: "Could not find the 'generation_options' column" } }) }) }) };
  const { error } = await saveGenerationOptions('lpb_pseo_plans', 'plan-1', SNAPSHOT, { db });
  assert.equal(error.code, 'PGRST204');
});

// Records the project every page is generated and published with.
function autoRunDeps(plan) {
  const seen = [];
  const store = new Map([['e1', { id: 'e1', keyword: 'k1', generation_status: 'queued' }]]);
  const deps = {
    fetchEntry: async (id) => store.get(id),
    setEntryStatus: async (id, generation_status) => (store.get(id).generation_status = generation_status),
    getContentForEntry: async ({ project }) => (seen.push(['generate', project]), { content: {} }),
    publishEntry: async ({ project, entry }) => {
      seen.push(['publish', project]);
      store.get(entry.id).generation_status = 'live';
      return { live: true };
    },
    fetchLatestPlan: async () => plan,
    fetchPlanEntries: async () => [...store.values()],
  };
  return { deps, seen };
}

test('bulk run / Resume: every page uses the plan\'s snapshot, not the project\'s current settings', async () => {
  const { deps, seen } = autoRunDeps({ id: 'plan-1', status: 'bulk', generation_options: SNAPSHOT });
  await runResumeAutoRun({ project: PROJECT, deps });
  assert.deepEqual(seen.map(([step]) => step), ['generate', 'publish']);
  for (const [, project] of seen) {
    assert.equal(project.ai_model, 'claude-sonnet-4-6');
    assert.deepEqual(project.content_preferences, SNAPSHOT.content_preferences);
  }
});

test('a plan without a snapshot ("Create new pages", older batches) runs with the project as it is', async () => {
  const { deps, seen } = autoRunDeps({ id: 'plan-1', status: 'draft' });
  await runResumeAutoRun({ project: PROJECT, deps });
  assert.equal(seen[0][1], PROJECT);
});

test('daily drip: each batch (and its credit check) uses the campaign\'s snapshot from the start', async () => {
  const project = [];
  const campaign = { id: 'c1', project_id: 'p1', plan_id: 'plan-1', pages_per_day: 1, publish_hour: 9, timezone: 'UTC', status: 'active', last_run_date: null, batches_started: 0, generation_options: SNAPSHOT };
  const entries = [{ id: 'e1', generation_status: 'drip_waiting', status: 'pending', created_at: '2026-12-01T00:00:00Z' }];
  const deps = {
    fetchCampaign: async () => campaign,
    updateCampaign: async () => {},
    fetchPlanEntries: async () => entries,
    releaseEntries: async () => {},
    cancelWaitingEntries: async () => {},
    fetchProject: async () => PROJECT,
    checkBatchCredits: async ({ project: p }) => (project.push(['credits', p]), { ok: true }),
    isAutoRunActive: () => false,
    runEntries: async ({ project: p }) => (project.push(['run', p]), { started: true, reason: 'complete' }),
    requestStop: () => {},
    now: () => new Date('2026-12-08T10:00:00Z'),
  };
  const r = await tickCampaign(campaign, { force: true, wait: true, deps });
  assert.equal(r.action, 'release');
  assert.deepEqual(project.map(([step]) => step), ['credits', 'run']);
  for (const [, p] of project) assert.equal(p.ai_model, 'claude-sonnet-4-6');
});

afterEach(() => _setDepsForTest(null));

test('Retry of one page from a batch (publish queue) uses its plan\'s snapshot', async () => {
  const published = [];
  let done;
  const finished = new Promise((resolve) => (done = resolve));
  _setDepsForTest({
    setStatus: async () => {},
    loadProject: async () => PROJECT,
    loadEntry: async (id) => ({ id, project_id: 'p1', plan_id: 'plan-1', keyword: 'k', generated_content: { ok: 1 } }),
    loadPlanOptions: async (planId) => (planId === 'plan-1' ? SNAPSHOT : null),
    publishEntry: async ({ project }) => (published.push(project), done(), { live: true }),
  });
  await enqueuePublish({ projectId: 'p1', entryId: 'e1', userId: 'u1' });
  await finished;
  assert.equal(published[0].ai_model, 'claude-sonnet-4-6');
  assert.deepEqual(published[0].content_preferences, SNAPSHOT.content_preferences);
});
