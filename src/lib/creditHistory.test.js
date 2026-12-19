import test from 'node:test';
import assert from 'node:assert/strict';
import { sortHistory, filterHistory, pageOf, nextSort } from './creditHistory.js';

const rows = [
  { type: 'used', credits: -14, at: '2026-12-10T10:00:00Z', keyword: 'b page' },
  { type: 'added', credits: 100, at: '2026-12-12T10:00:00Z', reason: 'top up' },
  { type: 'returned', credits: 10, at: '2026-12-11T10:00:00Z', keyword: 'a page' },
];

test('SCRUM-157: sort by date, credits, type and activity in both directions', () => {
  assert.deepEqual(sortHistory(rows, { key: 'at', dir: 'desc' }).map((r) => r.credits), [100, 10, -14]);
  assert.deepEqual(sortHistory(rows, { key: 'at', dir: 'asc' }).map((r) => r.credits), [-14, 10, 100]);
  assert.deepEqual(sortHistory(rows, { key: 'credits', dir: 'desc' }).map((r) => r.credits), [100, 10, -14]);
  assert.deepEqual(sortHistory(rows, { key: 'type', dir: 'asc' }).map((r) => r.type), ['added', 'returned', 'used']);
  assert.deepEqual(sortHistory(rows, { key: 'activity', dir: 'asc', activityOf: (r) => r.keyword || r.reason }).map((r) => r.credits), [10, -14, 100]);
  assert.equal(rows[0].credits, -14, 'input not mutated');
});

test('filter by type and page through results', () => {
  assert.equal(filterHistory(rows, 'used').length, 1);
  assert.equal(filterHistory(rows, 'all').length, 3);
  const many = Array.from({ length: 60 }, (_, i) => ({ credits: i }));
  const p = pageOf(many, 3, 25);
  assert.equal(p.pages, 3);
  assert.equal(p.rows.length, 10);
  assert.equal(pageOf(many, 99, 25).page, 3);
});

test('clicking a column toggles direction; a new column starts at its natural order', () => {
  assert.deepEqual(nextSort({ key: 'at', dir: 'desc' }, 'at'), { key: 'at', dir: 'asc' });
  assert.deepEqual(nextSort({ key: 'at', dir: 'desc' }, 'type'), { key: 'type', dir: 'asc' });
  assert.deepEqual(nextSort({ key: 'type', dir: 'asc' }, 'credits'), { key: 'credits', dir: 'desc' });
});
