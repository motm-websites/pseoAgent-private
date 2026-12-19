import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRunStatus, projectBadge } from './pseoStatus.js';

const e = (...statuses) => statuses.map((generation_status) => ({ generation_status }));

// SCRUM-161: dashboard card and project badge must agree.
test('a page stopped mid-publish and left committed: both say it needs attention', () => {
  const entries = e('committed');
  assert.equal(summarizeRunStatus({ entries, running: false }).label, 'Needs attention');
  assert.deepEqual(projectBadge({ entries }), { label: 'Needs attention', tone: 'failed' });
});

test('some live, some not confirmed live: not shown as complete or all-good', () => {
  const entries = e('live', 'verification_failed');
  assert.equal(summarizeRunStatus({ entries, running: false }).tone, 'failed');
  assert.equal(projectBadge({ entries }).label, 'Needs attention');
});

test('stopped pages: "Stopped", never "Complete"', () => {
  assert.equal(projectBadge({ entries: e('live', 'stopped') }).label, 'Stopped');
});

test('every page live: Complete / N pages live', () => {
  const entries = e('live', 'live');
  assert.deepEqual(projectBadge({ entries }), { label: 'Complete', tone: 'live' });
  assert.equal(summarizeRunStatus({ entries, running: false }).label, '2 pages live');
});

test('running wins', () => {
  assert.equal(projectBadge({ entries: e('generating'), running: true }).label, 'Running');
});
