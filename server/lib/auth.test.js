import test from 'node:test';
import assert from 'node:assert/strict';
import { supabase } from './supabase.js';
import { requireAuth } from './auth.js';

// SCRUM-149: an invalid bearer token must always get 401, never reach a route.
function run(authorization) {
  return new Promise((resolve) => {
    const req = { headers: authorization ? { authorization } : {} };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body, nextCalled: false }); return this; },
    };
    requireAuth(req, res, () => resolve({ status: 200, nextCalled: true, user: req.user }));
  });
}

test('no bearer token → 401', async () => {
  const r = await run(undefined);
  assert.equal(r.status, 401);
  assert.equal(r.nextCalled, false);
});

test('invalid token rejected by Supabase → 401', async (t) => {
  t.mock.method(supabase.auth, 'getUser', async () => ({ data: { user: null }, error: Object.assign(new Error('invalid JWT'), { status: 401 }) }));
  const r = await run('Bearer invalid123');
  assert.equal(r.status, 401);
  assert.equal(r.nextCalled, false);
});

test('getUser throwing → 401, not a hung request', async (t) => {
  t.mock.method(supabase.auth, 'getUser', async () => { throw new Error('malformed'); });
  const r = await run('Bearer invalid123');
  assert.equal(r.status, 401);
  assert.equal(r.nextCalled, false);
});

test('Supabase returning no user and no error → 401', async (t) => {
  t.mock.method(supabase.auth, 'getUser', async () => ({ data: { user: null }, error: null }));
  const r = await run('Bearer invalid123');
  assert.equal(r.status, 401);
});

test('valid token → next() with req.user', async (t) => {
  t.mock.method(supabase.auth, 'getUser', async () => ({ data: { user: { id: 'u1', email: 'a@b.c' } }, error: null }));
  const r = await run('Bearer good');
  assert.equal(r.nextCalled, true);
  assert.deepEqual(r.user, { id: 'u1', email: 'a@b.c' });
});
