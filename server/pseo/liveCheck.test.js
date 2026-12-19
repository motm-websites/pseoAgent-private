import test from 'node:test';
import assert from 'node:assert/strict';

// Env vars are read at module-load time (liveCheck.js's top-level consts), so
// they must be set BEFORE the module is imported — a fast retry delay keeps
// these tests quick without touching the real 5s/45s/8min production
// defaults (still exercised for real on the VPS/production process, which
// imports this module without these overrides).
process.env.PSEO_LIVE_CHECK_INITIAL_DELAY_MS = '5';
process.env.PSEO_LIVE_CHECK_MAX_DELAY_MS = '5';
process.env.PSEO_LIVE_CHECK_TIMEOUT_MS = '2000';

const { verifyPageLive } = await import('./liveCheck.js');

// verifyPageLive() calls the global fetch() directly (no injection seam in
// the source — a plain global, same as every other best-effort external call
// in this codebase). Swapped out for the duration of each test and always
// restored, so these tests never make a real network request.
const realFetch = globalThis.fetch;
function withFetch(impl, fn) {
  globalThis.fetch = impl;
  return fn().finally(() => {
    globalThis.fetch = realFetch;
  });
}

function jsonResponse({ status = 200, url, body = '' }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url: url || undefined,
    text: async () => body,
  };
}

// ---- Definitive-failure early exit (the actual feature this pass adds) ----

test('a real HTTP 404 reproduced on two consecutive attempts stops verification early — never all the way to timeout', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return jsonResponse({ status: 404 });
    },
    async () => {
      const result = await verifyPageLive({ url: 'https://example.com/missing-page', entryId: 'e1' });
      assert.equal(result.live, false);
      assert.equal(result.timedOut, false);
      assert.equal(result.definitive, true);
      assert.equal(result.attempts, 2, 'must stop right after the 2nd matching attempt, not run to timeout');
      assert.equal(result.lastStatus, 404);
    }
  );
  assert.equal(calls, 2);
});

test('a single 404 flake, then success, is treated as transient — never classified as definitive', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      if (calls === 1) return jsonResponse({ status: 404 });
      return jsonResponse({ status: 200, body: 'the generated page content, marker: my-keyword' });
    },
    async () => {
      const result = await verifyPageLive({ url: 'https://example.com/page', entryId: 'e1', expectedMarkers: ['my-keyword'] });
      assert.equal(result.live, true);
      assert.equal(result.definitive, undefined);
      assert.equal(result.attempts, 2);
    }
  );
  assert.equal(calls, 2);
});

test('a genuinely transient failure (network error) is NEVER classified as definitive, even reproduced many times — keeps retrying until timeout', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      throw new Error('ECONNRESET');
    },
    async () => {
      const result = await verifyPageLive({ url: 'https://example.com/page', entryId: 'e1' });
      assert.equal(result.live, false);
      assert.equal(result.timedOut, true);
      assert.equal(result.definitive, undefined);
      assert.ok(calls > 2, 'a network error must keep retrying past 2 attempts, unlike a reproduced 404');
    }
  );
});

test('a 500 reproduced repeatedly is NEVER classified as definitive — only 404/client-routing-not-found are', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return jsonResponse({ status: 500 });
    },
    async () => {
      const result = await verifyPageLive({ url: 'https://example.com/page', entryId: 'e1' });
      assert.equal(result.live, false);
      assert.equal(result.timedOut, true);
      assert.equal(result.definitive, undefined);
      assert.ok(calls > 2);
    }
  );
});

test('the definitive count resets when the classification changes between attempts — a 404 then a 500 then a 404 never reaches 2-in-a-row', async () => {
  const statuses = [404, 500, 404, 500];
  let calls = 0;
  await withFetch(
    async () => {
      const status = statuses[Math.min(calls, statuses.length - 1)];
      calls++;
      return jsonResponse({ status });
    },
    async () => {
      const result = await verifyPageLive({ url: 'https://example.com/page', entryId: 'e1' });
      assert.equal(result.timedOut, true);
      assert.equal(result.definitive, undefined);
    }
  );
});

// ---- Cooperative stop (shouldStop) ----

test('shouldStop() returning true is honored between attempts, distinct from a timeout or a failure', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return jsonResponse({ status: 500 });
    },
    async () => {
      const result = await verifyPageLive({
        url: 'https://example.com/page',
        entryId: 'e1',
        shouldStop: () => calls >= 1,
      });
      assert.equal(result.live, false);
      assert.equal(result.timedOut, false);
      assert.equal(result.stoppedByUser, true);
      assert.equal(result.definitive, undefined);
    }
  );
  assert.equal(calls, 1, 'must not attempt a 2nd fetch once shouldStop() is true');
});

test('shouldStop() is checked before the very first attempt too — a pre-stopped call makes zero fetch calls', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return jsonResponse({ status: 200 });
    },
    async () => {
      const result = await verifyPageLive({ url: 'https://example.com/page', entryId: 'e1', shouldStop: () => true });
      assert.equal(result.stoppedByUser, true);
      assert.equal(result.attempts, 0);
    }
  );
  assert.equal(calls, 0);
});

test('a successful response is still returned as live even with a shouldStop callback present (never stopped when it never returns true)', async () => {
  await withFetch(
    async () => jsonResponse({ status: 200, body: 'my-keyword content here' }),
    async () => {
      const result = await verifyPageLive({
        url: 'https://example.com/page',
        entryId: 'e1',
        expectedMarkers: ['my-keyword'],
        shouldStop: () => false,
      });
      assert.equal(result.live, true);
      assert.equal(result.stoppedByUser, undefined);
    }
  );
});

// ---- Sites that build themselves (waitForRebuild) ----

test('waitForRebuild: 404s while the site is still building are waited out, and the page is found once the build lands', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      if (calls <= 6) return jsonResponse({ status: 404 });
      return jsonResponse({ status: 200, body: 'new page, marker: my-keyword' });
    },
    async () => {
      const result = await verifyPageLive({ url: 'https://example.com/pseo/new', entryId: 'e1', expectedMarkers: ['my-keyword'], waitForRebuild: true });
      assert.equal(result.live, true, 'not given up after two 404s');
      assert.equal(result.definitive, undefined);
    }
  );
});

test('waitForRebuild: still 404 at the end -> a timeout (page stays "committed", re-checked later), never "definitive"', async () => {
  await withFetch(
    async () => jsonResponse({ status: 404 }),
    async () => {
      const result = await verifyPageLive({ url: 'https://example.com/pseo/slow', entryId: 'e1', waitForRebuild: true });
      assert.equal(result.live, false);
      assert.equal(result.definitive, undefined);
      assert.equal(result.timedOut, true);
    }
  );
});

test('SCRUM-159: a host that does not exist is reported as a website-address problem', async () => {
  const { networkErrorReason } = await import('./liveCheck.js');
  const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  assert.match(networkErrorReason(err, 'https://testify-solutions.forgegrowth/pseo-pages/a.html'), /testify-solutions\.forgegrowth does not exist \(ENOTFOUND\).*website address/);
  assert.match(networkErrorReason(new TypeError('fetch failed'), 'https://x.com/a'), /^network error: fetch failed$/);
});
