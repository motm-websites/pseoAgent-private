import test from 'node:test';
import assert from 'node:assert/strict';
import { formFromPreferences, buildContentPreferences, graphsOptions, showGraphsOption, optionsWithCredits, GRAPHS_OPTIONS, statsChargeNote } from './contentPreferences.js';

const CAPS = { toc: {}, ctaPlacement: {}, stats: { available: true, hidden: false, reason: null }, graphs: { available: true, hidden: false, reason: null } };

test('graphs: saved preference round-trips through the form', () => {
  assert.equal(formFromPreferences(null).graphs, 'off');
  const form = formFromPreferences({ graphs: true });
  assert.equal(form.graphs, 'on');
  assert.deepEqual(buildContentPreferences(form, CAPS), { value: { graphs: true }, error: null });
  assert.deepEqual(buildContentPreferences({ ...form, graphs: 'off' }, CAPS), { value: null, error: null });
});

test('graphs: hidden when the server has it off, disabled with the reason when it cannot run', () => {
  assert.equal(showGraphsOption({ graphs: { hidden: true } }), false);
  assert.equal(showGraphsOption(CAPS), true);
  const caps = { ...CAPS, graphs: { available: false, hidden: false, reason: 'Available with OpenAI only.' } };
  assert.deepEqual(graphsOptions(caps).find((o) => o.value === 'on'), { value: 'on', label: 'On', disabled: true, title: 'Available with OpenAI only.' });
  assert.deepEqual(buildContentPreferences({ ...formFromPreferences(null), graphs: 'on' }, caps), { value: null, error: 'Available with OpenAI only.', field: 'graphs' });
});

test('graphs: credits shown on the option and a charge note', () => {
  assert.equal(optionsWithCredits(GRAPHS_OPTIONS, 'graphs', { graphs: 2 })[1].label, 'On · +2 credits');
  assert.match(statsChargeNote({ breakdown: [{ component: 'graphs' }] }), /at least one chart/);
});
