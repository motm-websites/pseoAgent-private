import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planTick,
  isBatchRunnable,
  validateDripSettings,
  initialLastRunDate,
  localHourAndDate,
  summarizeCampaign,
  tickCampaign,
  pauseCampaign,
  cancelCampaign,
  resumeCampaign,
  CAMPAIGN_STATUS,
  MAX_PAGES_PER_DAY,
} from './dripCampaigns.js';
import { runResumeAutoRun, DRIP_WAITING_STATUS, DRIP_CANCELLED_STATUS, BULK_PLAN_STATUS } from './autoRunner.js';

// 2026-12-07 10:30 in Asia/Kolkata (UTC+5:30) = 05:00 UTC.
const AT_1030_IST = new Date('2026-12-07T05:00:00Z');
const AT_0800_IST = new Date('2026-12-07T02:30:00Z');

const waiting = (id) => ({ id, generation_status: DRIP_WAITING_STATUS });
const campaignOf = (over = {}) => ({
  id: 'c1',
  project_id: 'p1',
  plan_id: 'plan1',
  status: 'active',
  pages_per_day: 2,
  publish_hour: 9,
  timezone: 'Asia/Kolkata',
  last_run_date: null,
  batches_started: 0,
  ...over,
});

test('localHourAndDate uses the campaign timezone', () => {
  assert.deepEqual(localHourAndDate('Asia/Kolkata', AT_1030_IST), { hour: 10, dateStr: '2026-12-07' });
  assert.deepEqual(localHourAndDate('America/Los_Angeles', AT_1030_IST), { hour: 21, dateStr: '2026-12-06' });
  assert.deepEqual(localHourAndDate('Not/AZone', AT_1030_IST), { hour: 5, dateStr: '2026-12-07' });
});

test('planTick releases the next N waiting pages once the publish hour has passed', () => {
  const entries = ['a', 'b', 'c', 'd'].map(waiting);
  const plan = planTick({ campaign: campaignOf(), entries, now: AT_1030_IST });
  assert.equal(plan.action, 'release');
  assert.deepEqual(plan.entries.map((e) => e.id), ['a', 'b']);
  assert.equal(plan.today, '2026-12-07');
});

test('planTick waits for the publish hour and releases only once a day', () => {
  const entries = ['a', 'b', 'c'].map(waiting);
  assert.equal(planTick({ campaign: campaignOf(), entries, now: AT_0800_IST }).action, 'skip');
  assert.equal(planTick({ campaign: campaignOf({ last_run_date: '2026-12-07' }), entries, now: AT_1030_IST }).action, 'skip');
  // "Run next batch now" ignores both.
  assert.equal(planTick({ campaign: campaignOf({ last_run_date: '2026-12-07' }), entries, now: AT_0800_IST, force: true }).action, 'release');
});

test('planTick finishes released pages (incl. ones a restart cut off) before releasing more', () => {
  const entries = [
    { id: 'a', generation_status: 'live' },
    { id: 'b', generation_status: 'failed', generation_error: 'Interrupted by a server restart while this page was "generating" — click Retry Page to try again.' },
    { id: 'c', generation_status: 'failed', generation_error: 'model error' },
    waiting('d'),
  ];
  const plan = planTick({ campaign: campaignOf({ last_run_date: '2026-12-07' }), entries, now: AT_1030_IST });
  assert.equal(plan.action, 'run');
  assert.deepEqual(plan.entries.map((e) => e.id), ['b']);
});

test('planTick completes when nothing is waiting or runnable, and skips paused campaigns', () => {
  const done = [{ id: 'a', generation_status: 'live' }, { id: 'b', generation_status: 'failed', generation_error: 'x' }];
  assert.equal(planTick({ campaign: campaignOf(), entries: done, now: AT_1030_IST }).action, 'complete');
  assert.equal(planTick({ campaign: campaignOf({ status: 'paused' }), entries: [waiting('a')], now: AT_1030_IST }).action, 'skip');
});

test('isBatchRunnable leaves waiting, cancelled, queued-for-publish and deleted pages alone', () => {
  for (const s of [DRIP_WAITING_STATUS, DRIP_CANCELLED_STATUS, 'publish_queued', 'deleted', 'live', 'committed', 'verification_failed']) {
    assert.equal(isBatchRunnable({ generation_status: s }), false, s);
  }
  for (const s of ['queued', 'generating', 'generated', 'stopped']) assert.equal(isBatchRunnable({ generation_status: s }), true, s);
});

test('validateDripSettings', () => {
  assert.deepEqual(validateDripSettings({ pagesPerDay: 10, timezone: 'Asia/Kolkata' }).value, { pagesPerDay: 10, publishHour: 9, timezone: 'Asia/Kolkata' });
  assert.equal(validateDripSettings({ pagesPerDay: MAX_PAGES_PER_DAY + 1 }).ok, false);
  assert.equal(validateDripSettings({ pagesPerDay: 0 }).ok, false);
  assert.equal(validateDripSettings({ pagesPerDay: 5, publishHour: 24 }).ok, false);
  assert.equal(validateDripSettings({ pagesPerDay: 5, timezone: 'Mars/Base' }).ok, false);
  assert.deepEqual(validateDripSettings({ pagesPerDay: 3 }, { partial: true }).value, { pagesPerDay: 3 });
});

test('initialLastRunDate: a start after today\'s publish hour waits for tomorrow', () => {
  assert.equal(initialLastRunDate({ publishHour: 9, timezone: 'Asia/Kolkata', startNow: false, now: AT_1030_IST }), '2026-12-07');
  assert.equal(initialLastRunDate({ publishHour: 9, timezone: 'Asia/Kolkata', startNow: false, now: AT_0800_IST }), null);
  assert.equal(initialLastRunDate({ publishHour: 9, timezone: 'Asia/Kolkata', startNow: true, now: AT_1030_IST }), null);
});

test('summarizeCampaign: day X of Y and the next batch', () => {
  const entries = [
    ...Array.from({ length: 20 }, (_, i) => ({ id: `l${i}`, generation_status: 'live' })),
    { id: 'f', generation_status: 'failed', generation_error: 'boom' },
    ...Array.from({ length: 479 }, (_, i) => waiting(`w${i}`)),
  ];
  const s = summarizeCampaign({ campaign: campaignOf({ pages_per_day: 10, batches_started: 3, last_run_date: '2026-12-07' }), entries, now: AT_1030_IST });
  assert.equal(s.day, 3);
  assert.equal(s.totalDays, 3 + 48);
  assert.deepEqual(s.counts, { total: 500, published: 20, failed: 1, waiting: 479, cancelled: 0, inProgress: 0 });
  assert.deepEqual(s.nextBatch, { date: '2026-12-08', hour: 9, timezone: 'Asia/Kolkata', dueNow: false, pages: 10 });
});

function fakeDeps({ entries, campaign, creditOk = true, runResult = { reason: 'complete', liveCount: 0 } }) {
  const store = new Map(entries.map((e) => [e.id, { ...e }]));
  let camp = { ...campaign };
  const log = [];
  const deps = {
    fetchCampaign: async () => camp,
    updateCampaign: async (_id, fields) => {
      camp = { ...camp, ...fields };
      log.push(['update', fields]);
    },
    fetchPlanEntries: async () => [...store.values()],
    releaseEntries: async (ids) => {
      for (const id of ids) Object.assign(store.get(id), { generation_status: 'queued', status: 'approved' });
      log.push(['release', ids]);
    },
    cancelWaitingEntries: async () => {
      for (const e of store.values()) if (e.generation_status === DRIP_WAITING_STATUS) e.generation_status = DRIP_CANCELLED_STATUS;
    },
    fetchProject: async () => ({ id: camp.project_id }),
    checkBatchCredits: async ({ pages }) => (creditOk ? { ok: true } : { ok: false, needed: pages * 10, available: 5 }),
    isAutoRunActive: () => false,
    runEntries: async ({ entries: run }) => {
      log.push(['run', run.map((e) => e.id)]);
      for (const e of run) store.get(e.id).generation_status = 'live';
      return { started: true, ...runResult };
    },
    requestStop: (id) => log.push(['stop', id]),
    now: () => AT_1030_IST,
  };
  return { deps, store, log, campaign: () => camp };
}

test('tickCampaign releases and runs today\'s batch, and marks the day used', async () => {
  const f = fakeDeps({ entries: ['a', 'b', 'c'].map(waiting), campaign: campaignOf() });
  const r = await tickCampaign(f.campaign(), { wait: true, deps: f.deps });
  assert.equal(r.action, 'release');
  assert.deepEqual(f.log.find((l) => l[0] === 'run')[1], ['a', 'b']);
  assert.equal(f.campaign().last_run_date, '2026-12-07');
  assert.equal(f.campaign().batches_started, 1);
  assert.equal(f.store.get('c').generation_status, DRIP_WAITING_STATUS);
  // Same day again: nothing.
  assert.equal((await tickCampaign(f.campaign(), { wait: true, deps: f.deps })).action, 'skip');
});

test('tickCampaign completes the campaign after the last batch', async () => {
  const f = fakeDeps({ entries: ['a', 'b'].map(waiting), campaign: campaignOf() });
  await tickCampaign(f.campaign(), { wait: true, deps: f.deps });
  assert.equal(f.campaign().status, CAMPAIGN_STATUS.completed);
});

test('tickCampaign pauses instead of releasing when credits are short (enforce mode)', async () => {
  const f = fakeDeps({ entries: ['a', 'b'].map(waiting), campaign: campaignOf(), creditOk: false });
  const r = await tickCampaign(f.campaign(), { wait: true, deps: f.deps });
  assert.equal(r.reason, 'insufficient-credits');
  assert.equal(f.campaign().status, CAMPAIGN_STATUS.paused);
  assert.ok(!f.log.some((l) => l[0] === 'release'));
});

test('a user Stop during a batch pauses the campaign', async () => {
  const f = fakeDeps({ entries: ['a', 'b', 'c'].map(waiting), campaign: campaignOf(), runResult: { stopped: true, reason: 'user-stop' } });
  await tickCampaign(f.campaign(), { wait: true, deps: f.deps });
  assert.equal(f.campaign().status, CAMPAIGN_STATUS.paused);
  assert.match(f.campaign().pause_reason, /Stopped by you/);
});

test('tickCampaign leaves the batch alone while another run is active on the project', async () => {
  const f = fakeDeps({ entries: ['a'].map(waiting), campaign: campaignOf() });
  f.deps.isAutoRunActive = () => true;
  assert.equal((await tickCampaign(f.campaign(), { wait: true, deps: f.deps })).action, 'skip');
  assert.equal(f.log.length, 0);
});

test('pause, resume and cancel', async () => {
  const f = fakeDeps({ entries: ['a', 'b', 'c'].map(waiting), campaign: campaignOf({ last_run_date: '2026-12-07' }) });
  assert.equal((await pauseCampaign(f.campaign(), { deps: f.deps })).ok, true);
  assert.equal(f.campaign().status, CAMPAIGN_STATUS.paused);
  const resumed = await resumeCampaign(f.campaign(), { deps: f.deps });
  assert.equal(resumed.ok, true);
  assert.equal(f.campaign().status, CAMPAIGN_STATUS.active);
  assert.equal(resumed.tick.action, 'skip'); // today's batch already released
  assert.equal((await cancelCampaign(f.campaign(), { deps: f.deps })).ok, true);
  assert.equal(f.campaign().status, CAMPAIGN_STATUS.cancelled);
  assert.ok([...f.store.values()].every((e) => e.generation_status === DRIP_CANCELLED_STATUS));
});

test('Resume run on the run page never starts pages waiting for a later day', async () => {
  const store = [
    { id: 'a', generation_status: 'failed', generation_error: 'x' },
    { id: 'b', generation_status: DRIP_WAITING_STATUS },
    { id: 'c', generation_status: DRIP_CANCELLED_STATUS },
  ];
  const started = [];
  const deps = {
    fetchLatestPlan: async () => ({ id: 'plan1', status: BULK_PLAN_STATUS }),
    fetchPlanEntries: async () => store,
    fetchEntry: async (id) => store.find((e) => e.id === id),
    setEntryStatus: async (id, s) => (store.find((e) => e.id === id).generation_status = s),
    getContentForEntry: async ({ entry }) => started.push(entry.id),
    publishEntry: async () => ({ live: true }),
  };
  await runResumeAutoRun({ project: { id: 'p-resume' }, deps });
  assert.deepEqual(started, ['a']);
});
