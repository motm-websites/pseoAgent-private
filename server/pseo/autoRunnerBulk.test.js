import test from 'node:test';
import assert from 'node:assert/strict';
import { processEntriesSequentially, runResumeAutoRun, BULK_PLAN_STATUS, MAX_CONSECUTIVE_FAILURES } from './autoRunner.js';

// "Automated pages" bulk runs: a failed page is skipped and the run carries
// on (continueOnFailure), unlike normal runs, which stop at the first failure.

function makeStore(ids, { failGenerate = [], failPublish = [] } = {}) {
  const store = new Map(ids.map((id) => [id, { id, keyword: id, generation_status: 'queued' }]));
  const calls = [];
  const deps = {
    fetchEntry: async (id) => store.get(id) || null,
    setEntryStatus: async (id, status, error = null) => {
      const e = store.get(id);
      if (e) Object.assign(e, { generation_status: status, generation_error: error });
    },
    getContentForEntry: async ({ entry }) => {
      calls.push(`generate:${entry.id}`);
      if (failGenerate.includes(entry.id)) throw new Error('model error');
      return { content: {} };
    },
    publishEntry: async ({ entry }) => {
      calls.push(`publish:${entry.id}`);
      if (failPublish.includes(entry.id)) return { published: false, message: 'publish broke' };
      store.get(entry.id).generation_status = 'live';
      return { live: true };
    },
    fetchLatestPlan: async () => ({ id: 'plan-1', status: BULK_PLAN_STATUS }),
    fetchPlanEntries: async () => [...store.values()],
  };
  return { store, calls, deps };
}

test('bulk: a failed generation is skipped and later pages still run', async () => {
  const { store, deps } = makeStore(['e1', 'e2', 'e3'], { failGenerate: ['e2'] });
  const entries = [...store.values()];
  const result = await processEntriesSequentially({ project: { id: 'pb1' }, entries, logTag: '[t]', deps, continueOnFailure: true });
  assert.equal(result.stopped, false);
  assert.equal(result.failedCount, 1);
  assert.equal(store.get('e1').generation_status, 'live');
  assert.equal(store.get('e2').generation_status, 'failed');
  assert.equal(store.get('e3').generation_status, 'live');
});

test('bulk: a failed publish is skipped and later pages still run', async () => {
  const { store, calls, deps } = makeStore(['e1', 'e2', 'e3'], { failPublish: ['e1'] });
  const result = await processEntriesSequentially({ project: { id: 'pb2' }, entries: [...store.values()], logTag: '[t]', deps, continueOnFailure: true });
  assert.equal(result.stopped, false);
  assert.equal(store.get('e1').generation_status, 'failed');
  assert.ok(calls.includes('publish:e3'));
});

test(`bulk: ${MAX_CONSECUTIVE_FAILURES} failures in a row stop the run`, async () => {
  const ids = ['e1', 'e2', 'e3', 'e4', 'e5'];
  const { store, calls, deps } = makeStore(ids, { failGenerate: ['e1', 'e2', 'e3', 'e4'] });
  const result = await processEntriesSequentially({ project: { id: 'pb3' }, entries: [...store.values()], logTag: '[t]', deps, continueOnFailure: true });
  assert.equal(result.stopped, true);
  assert.equal(result.reason, 'too-many-failures');
  assert.equal(result.stoppedAt, MAX_CONSECUTIVE_FAILURES - 1);
  assert.ok(!calls.includes('generate:e4'));
  assert.equal(store.get('e5').generation_status, 'queued');
});

test('bulk: a success in between resets the failures-in-a-row count', async () => {
  const ids = ['e1', 'e2', 'e3', 'e4', 'e5'];
  const { store, deps } = makeStore(ids, { failGenerate: ['e1', 'e2', 'e4', 'e5'] });
  const result = await processEntriesSequentially({ project: { id: 'pb4' }, entries: [...store.values()], logTag: '[t]', deps, continueOnFailure: true });
  assert.equal(result.stopped, false);
  assert.equal(result.failedCount, 4);
  assert.equal(store.get('e3').generation_status, 'live');
});

test('normal runs still stop at the first failure', async () => {
  const { store, calls, deps } = makeStore(['e1', 'e2'], { failGenerate: ['e1'] });
  const result = await processEntriesSequentially({ project: { id: 'pb5' }, entries: [...store.values()], logTag: '[t]', deps });
  assert.equal(result.stopped, true);
  assert.equal(result.reason, 'generation-failed');
  assert.ok(!calls.includes('generate:e2'));
});

test('resume of a bulk plan keeps going past failures; a normal plan does not', async () => {
  const bulk = makeStore(['e1', 'e2'], { failGenerate: ['e1'] });
  const r1 = await runResumeAutoRun({ project: { id: 'pb6' }, deps: bulk.deps });
  assert.equal(r1.stopped, false);
  assert.equal(bulk.store.get('e2').generation_status, 'live');

  const normal = makeStore(['e1', 'e2'], { failGenerate: ['e1'] });
  normal.deps.fetchLatestPlan = async () => ({ id: 'plan-1', status: 'draft' });
  const r2 = await runResumeAutoRun({ project: { id: 'pb7' }, deps: normal.deps });
  assert.equal(r2.stopped, true);
  assert.equal(normal.store.get('e2').generation_status, 'queued');
});
