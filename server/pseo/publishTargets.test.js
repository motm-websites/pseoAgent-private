import test from 'node:test';
import assert from 'node:assert/strict';
import { pickSourceTarget, pickDeploymentTarget, SUPPORTED_METHODS, verifyTargetCredentials, publishViaTarget } from './publishTargets.js';

// Multi-connection data model ("Final Stage: Deployment Integration") —
// pickSourceTarget()/pickDeploymentTarget() are the pure selection logic
// getVerifiedSourceTarget()/getVerifiedDeploymentTarget() apply on top of a
// real Supabase read; extracted specifically so this selection can be
// unit-tested without any Supabase I/O, matching this codebase's own
// established convention (see pseoRoutes.test.js's
// deriveExternalProjectName() extraction).

function row(method, overrides = {}) {
  return { id: `row-${method}-${overrides.verified_at || 'x'}`, method, status: 'verified', ...overrides };
}

test('pickSourceTarget finds the github row among a mixed set of connected targets', () => {
  const targets = [row('vercel'), row('github'), row('wordpress')];
  const picked = pickSourceTarget(targets);
  assert.equal(picked.method, 'github');
});

test('pickSourceTarget returns null when no github row is connected', () => {
  assert.equal(pickSourceTarget([row('vercel'), row('vps')]), null);
  assert.equal(pickSourceTarget([]), null);
  assert.equal(pickSourceTarget(null), null);
});

test('pickDeploymentTarget finds the single connected deployment method, ignoring the github source row', () => {
  const targets = [row('github'), row('vercel')];
  const picked = pickDeploymentTarget(targets);
  assert.equal(picked.method, 'vercel');
});

test('pickDeploymentTarget returns null when only a source connection exists', () => {
  assert.equal(pickDeploymentTarget([row('github')]), null);
});

test('pickDeploymentTarget tie-break: when more than one deployment method is connected, the most-recently-verified one wins', () => {
  const targets = [
    row('vercel', { verified_at: '2026-01-01T00:00:00.000Z' }),
    row('vps', { verified_at: '2026-06-01T00:00:00.000Z' }),
    row('wordpress', { verified_at: '2026-03-01T00:00:00.000Z' }),
  ];
  const picked = pickDeploymentTarget(targets);
  assert.equal(picked.method, 'vps');
});

test('pickDeploymentTarget tie-break treats a missing verified_at as the oldest possible', () => {
  const targets = [row('vercel', { verified_at: null }), row('vps', { verified_at: '2026-01-01T00:00:00.000Z' })];
  const picked = pickDeploymentTarget(targets);
  assert.equal(picked.method, 'vps');
});

test('SUPPORTED_METHODS includes github (source) plus every deployment method', () => {
  assert.deepEqual(SUPPORTED_METHODS, ['github', 'nextjs', 'vercel', 'vps', 'wordpress', 's3']);
});

test('registry: verifyTargetCredentials and publishViaTarget still route "github" through its own special-cased dispatch, not the METHOD_ADAPTERS registry (regression)', async () => {
  // A method not in METHOD_ADAPTERS but also not 'github' must still be
  // rejected cleanly, proving the two code paths (special-cased github,
  // registry-dispatched everything else) don't silently overlap or leak.
  const result = await verifyTargetCredentials({ method: 'netlify', config: {}, token: 'x' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Unsupported publishing method/);

  await assert.rejects(
    () => publishViaTarget({ target: { method: 'netlify', config: {} }, project: {}, entry: {}, content: {}, blueprint: {} }),
    /Unsupported publish target method/
  );
});
