import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateContentPreferences, statsCapability, statsRequested, checkPreferencesSupported, projectCapabilities } from './contentPreferences.js';
import { pageComponents, creditsForComponents, deliveredComponents, citedStatsCount, DEFAULT_COMPONENT_CREDITS, MIN_BILLED_STATS } from '../billing/creditRules.js';

// Runs fn with PSEO_STATS_ENABLED / AI_PROVIDER set, then restores them.
async function withEnv(env, fn) {
  const before = { PSEO_STATS_ENABLED: process.env.PSEO_STATS_ENABLED, AI_PROVIDER: process.env.AI_PROVIDER };
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}
const ON = { PSEO_STATS_ENABLED: 'true', AI_PROVIDER: undefined };
const openai = (prefs) => ({ ai_provider: 'openai', content_preferences: prefs });
const claude = (prefs) => ({ ai_provider: 'claude', content_preferences: prefs });

// ---- validation ----

test('validation: stats true is stored, false is the default (not stored), anything else is rejected', () => {
  assert.deepEqual(validateContentPreferences({ stats: true }), { valid: true, value: { stats: true } });
  assert.deepEqual(validateContentPreferences({ stats: false }), { valid: true, value: null });
  assert.deepEqual(validateContentPreferences({ stats: true, toc: { placement: 'left' } }).value, { toc: { placement: 'left' }, stats: true });
  assert.deepEqual(validateContentPreferences({ stats: 'yes' }), { valid: false, error: 'stats must be true or false' });
  assert.equal(validateContentPreferences({ stats: 1 }).valid, false);
});

// ---- the gate: master switch AND OpenAI (+ the project option) ----

test('statsCapability: needs the server switch and the OpenAI provider', () =>
  withEnv({ PSEO_STATS_ENABLED: undefined, AI_PROVIDER: undefined }, async () => {
    assert.deepEqual(statsCapability(openai(null)), { available: false, hidden: true, reason: 'Not enabled on this server.' }, 'switch off: option hidden');
    process.env.PSEO_STATS_ENABLED = 'true';
    assert.deepEqual(statsCapability(claude(null)), { available: false, hidden: false, reason: 'Available with OpenAI only.' }, 'Claude: shown, greyed out');
    assert.deepEqual(statsCapability(openai(null)), { available: true, hidden: false, reason: null });
    assert.equal(statsCapability({}).available, true, 'no provider saved -> server default (openai)');
    process.env.AI_PROVIDER = 'claude';
    assert.equal(statsCapability({}).available, false, 'no provider saved, AI_PROVIDER=claude -> claude');
  }));

test('statsRequested: only when the project option is on AND it can run', () =>
  withEnv(ON, async () => {
    assert.equal(statsRequested(openai({ stats: true })), true);
    assert.equal(statsRequested(openai(null)), false, 'option off');
    assert.equal(statsRequested(claude({ stats: true })), false, 'Claude project');
    process.env.PSEO_STATS_ENABLED = 'false';
    assert.equal(statsRequested(openai({ stats: true })), false, 'master switch off');
  }));

test('saving: the server refuses stats: true for a project where it cannot run (not only the UI)', () =>
  withEnv(ON, async () => {
    assert.equal(checkPreferencesSupported({ stats: true }, 'github', claude(null)), 'Data-backed statistics & charts: Available with OpenAI only.');
    assert.equal(checkPreferencesSupported({ stats: true }, 'github', openai(null)), null);
    assert.equal(checkPreferencesSupported({ stats: true }, 'wordpress', openai(null)), null, 'works with every publishing method');
    assert.deepEqual(projectCapabilities('github', claude(null)).stats, { available: false, hidden: false, reason: 'Available with OpenAI only.' });
  }));

test('switch off: the option is hidden and nothing is priced, so no cost line can mention it', () =>
  withEnv({ PSEO_STATS_ENABLED: undefined, AI_PROVIDER: undefined }, async () => {
    assert.equal(projectCapabilities('github', openai({ stats: true })).stats.hidden, true);
    const components = pageComponents(openai({ stats: true })); // even with the option saved as on
    assert.equal(components.stats, false);
    assert.ok(!creditsForComponents(components).breakdown.some((b) => b.component === 'stats'));
  }));

// ---- credits ----

test('credits: the stats component (3 by default) is priced only when stats will run', () =>
  withEnv(ON, async () => {
    assert.equal(DEFAULT_COMPONENT_CREDITS.stats, 3);
    assert.equal(pageComponents(openai({ stats: true })).stats, true);
    assert.equal(pageComponents(claude({ stats: true })).stats, false, 'never charged where it cannot run');
    const { total, breakdown } = creditsForComponents(pageComponents(openai({ stats: true })));
    assert.equal(total, 13);
    assert.deepEqual(breakdown.at(-1), { component: 'stats', label: 'Data-backed stats', credits: 3 });
    assert.equal(creditsForComponents({ stats: true }, { ...DEFAULT_COMPONENT_CREDITS, stats: 4 }).total, 14, 'admin value used');
  }));

const STATS = [{ id: 's1' }, { id: 's2' }, { id: 's3' }];
const page = (html, extra = {}) => ({ stats: STATS, sections: [{ bodyHtml: html }], faq: [], conclusion: { bodyHtml: '' }, ...extra });

test('credits: stats are charged only when 2+ verified stats are actually cited', () => {
  assert.equal(MIN_BILLED_STATS, 2);
  const requested = { stats: true };
  assert.equal(deliveredComponents(requested, page('<p>a [S1] b [S2]</p>')).stats, true);
  assert.equal(deliveredComponents(requested, page('<p>a [S1] b [S1]</p>')).stats, false, 'the same stat twice counts once');
  assert.equal(deliveredComponents(requested, page('<p>a [S1] b [S9]</p>')).stats, false, 'a marker with no verified stat does not count');
  assert.equal(deliveredComponents(requested, page('<p>a [S1]</p>', { faq: [{ answerHtml: '<p>[S3]</p>' }] })).stats, true, 'FAQ and conclusion count too');
  assert.equal(deliveredComponents(requested, page('<p>[S1] [S2]</p>', { stats: [] })).stats, false, 'no verified stats');
  assert.equal(deliveredComponents({ stats: false }, page('<p>[S1] [S2]</p>')).stats, false, 'never charged if not requested');
  assert.equal(citedStatsCount(page('<p>[s2] [S3] [S2]</p>')), 2);
});

test('admin settings UI sends every credit component the server requires (saving cannot break)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const jsx = fs.readFileSync(path.join(here, '../../src/components/pseo-agent/CreditAdminSections.jsx'), 'utf8');
  const uiKeys = [...jsx.slice(jsx.indexOf('const COMPONENTS = [')).matchAll(/\{ key: '([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(uiKeys.sort(), Object.keys(DEFAULT_COMPONENT_CREDITS).sort());
});
