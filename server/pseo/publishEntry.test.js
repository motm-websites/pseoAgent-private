import test from 'node:test';
import assert from 'node:assert/strict';
import { decidePublishVerificationOutcome, resolveExpectedLiveUrl } from './publishEntry.js';

// resolveExpectedLiveUrl() — the fix for a confirmed production bug: a VPS
// publish's `filePath` is a server-side FILESYSTEM path (e.g.
// "/var/www/quickicp-pseo/ai-company-search.html"), but the old code always
// fell back to deriveExpectedLiveUrl(sourceUrl, filePath) whenever an
// adapter didn't report its own `url` — a fallback that only makes sense for
// the GitHub external-target publisher's own pseo-pages/<slug>.html file
// layout, where `filePath` genuinely IS a URL-shaped route. Applied to a VPS
// filesystem path, it produced
// "https://www.quickicp.com/var/www/quickicp-pseo/ai-company-search.html" —
// a URL that can never resolve, guaranteeing every VPS publish's live-check
// times out after 8 minutes. These tests pin the fix down directly: the
// fallback is now scoped to 'github' only.

test('resolveExpectedLiveUrl: prefers the adapter\'s own reported url, regardless of method', () => {
  const url = resolveExpectedLiveUrl({
    publishResult: { url: 'https://www.quickicp.com/ai-company-search.html', filePath: '/var/www/quickicp-pseo/ai-company-search.html' },
    targetMethod: 'vps',
    sourceUrl: 'https://www.quickicp.com',
  });
  assert.equal(url, 'https://www.quickicp.com/ai-company-search.html');
});

test('resolveExpectedLiveUrl: the QuickICP regression — a VPS filesystem filePath is NEVER glued onto sourceUrl when url is missing', () => {
  const url = resolveExpectedLiveUrl({
    publishResult: { url: null, filePath: '/var/www/quickicp-pseo/ai-company-search.html' },
    targetMethod: 'vps',
    sourceUrl: 'https://www.quickicp.com',
  });
  // Must be null (skip live-check), never the malformed concatenation.
  assert.equal(url, null);
});

test('resolveExpectedLiveUrl: the deriveExpectedLiveUrl fallback still applies for the github method, unchanged', () => {
  const url = resolveExpectedLiveUrl({
    publishResult: { url: null, filePath: '/pseo-pages/best-cnc-guide.html' },
    targetMethod: 'github',
    sourceUrl: 'https://myshop.example',
  });
  assert.equal(url, 'https://myshop.example/pseo-pages/best-cnc-guide.html');
});

test('resolveExpectedLiveUrl: no url and no method-specific fallback (e.g. wordpress/vercel with a missing url) resolves to null, never a guess', () => {
  assert.equal(
    resolveExpectedLiveUrl({ publishResult: { url: null, filePath: null }, targetMethod: 'wordpress', sourceUrl: 'https://myshop.example' }),
    null
  );
  assert.equal(
    resolveExpectedLiveUrl({ publishResult: { url: null, filePath: 'my-site.vercel.app' }, targetMethod: 'vercel', sourceUrl: null }),
    null
  );
});

// decidePublishVerificationOutcome() is the pure "given verifyPageLive()'s
// own result, what should be written to lpb_pseo_entries, and is this page
// actually LIVE" decision (CLAUDE.md's Final Stage deployment integration,
// step 6: "only mark the PSEO page LIVE when verification succeeds").
// verifyPageLive() itself is NOT re-implemented or re-tested here — this
// only exercises the decision that consumes its output, matching this
// codebase's own established convention for testing route/orchestration
// logic without network/Supabase I/O (see pseoRoutes.test.js's
// deriveExternalProjectName() extraction).

test('live verification success — marks the entry published/live with the expected fields', () => {
  const verify = { live: true, timedOut: false, attempts: 2, elapsedMs: 4200, lastStatus: 200, detail: 'content marker matched' };
  const publishResult = { provider: 'wordpress', filePath: null, message: 'Created a new WordPress post.' };

  const decision = decidePublishVerificationOutcome({ verify, expectedUrl: 'https://myshop.example/best-cnc-guide/', publishResult });

  assert.equal(decision.live, true);
  assert.equal(decision.fields.status, 'published');
  assert.equal(decision.fields.live_url, 'https://myshop.example/best-cnc-guide/');
  assert.equal(decision.fields.generation_status, 'live');
  assert.equal(decision.fields.generation_error, null);
  assert.ok(decision.fields.published_at);
  assert.ok(decision.fields.verified_at);
});

test('live verification failure (timeout) — never marks the entry published/live, records a clear reason', () => {
  const verify = { live: false, timedOut: true, attempts: 6, elapsedMs: 480000, lastStatus: 200, detail: 'response resolved to the site homepage' };
  const publishResult = { provider: 'vercel', filePath: null, message: 'Deploy Hook triggered and the resulting Vercel deployment is READY.' };

  const decision = decidePublishVerificationOutcome({ verify, expectedUrl: 'https://my-site.vercel.app', publishResult });

  assert.equal(decision.live, false);
  assert.equal(decision.fields.generation_status, 'committed');
  assert.match(decision.fields.generation_error, /timed out/i);
  assert.match(decision.fields.generation_error, /Deploy Hook triggered/);
  // The success fields must never be present on a non-live outcome.
  assert.equal('status' in decision.fields, false);
  assert.equal('live_url' in decision.fields, false);
});

test('live verification failure (HTTP responded but content unrecognizable) — still never marks LIVE', () => {
  // Mirrors CLAUDE.md's explicit requirement: "if HTTP responds but
  // recognizable generated content is missing, do NOT mark it LIVE."
  const verify = {
    live: false,
    timedOut: false,
    attempts: 1,
    elapsedMs: 900,
    lastStatus: 200,
    detail: 'rendered page did not contain any recognizable content from the generated page',
  };
  const publishResult = { provider: 'vps', filePath: null, message: 'Deploy webhook triggered successfully.' };

  const decision = decidePublishVerificationOutcome({ verify, expectedUrl: 'https://mysite.com/insights/best-cnc-guide', publishResult });

  assert.equal(decision.live, false);
  assert.equal(decision.fields.generation_status, 'committed');
  assert.match(decision.fields.generation_error, /recognizable content/i);
});

test('no expected URL at all — still resolves to a clear non-live outcome, never throws', () => {
  const verify = { live: false, timedOut: false, attempts: 0, elapsedMs: 0, lastStatus: null, detail: 'Could not derive a public URL to check' };
  const publishResult = { provider: 'vps', filePath: null, message: 'Deploy webhook triggered successfully.' };

  const decision = decidePublishVerificationOutcome({ verify, expectedUrl: null, publishResult });

  assert.equal(decision.live, false);
  assert.match(decision.fields.generation_error, /\(no URL\)/);
});

// Stop/Resume + definitive-failure classification — new branches.

test('a user-requested stop mid-verification is never treated as a failure or the ambiguous "committed" outcome', () => {
  const verify = { live: false, timedOut: false, stoppedByUser: true, attempts: 2, elapsedMs: 9000, lastStatus: 200, detail: 'Verification stopped by user request' };
  const publishResult = { provider: 'vps', filePath: null, message: 'Uploaded via SFTP.' };

  const decision = decidePublishVerificationOutcome({ verify, expectedUrl: 'https://mysite.com/page', publishResult });

  assert.equal(decision.live, false);
  assert.equal(decision.stopped, true);
  assert.equal(decision.fields.generation_status, 'stopped');
  assert.equal(decision.fields.stopped_by_user, true);
  assert.equal(decision.fields.stopped_at_stage, 'verifying');
  assert.equal(decision.fields.generation_error, null);
});

test('a definitive verification failure (reproduced 404/routing-not-found) is distinct from the ambiguous timeout outcome', () => {
  const verify = { live: false, timedOut: false, definitive: true, attempts: 2, elapsedMs: 13500, lastStatus: 404, detail: 'HTTP 404' };
  const publishResult = { provider: 'github', filePath: '/pseo-pages/best-cnc-guide.html', message: 'Committed to GitHub.' };

  const decision = decidePublishVerificationOutcome({ verify, expectedUrl: 'https://myshop.example/pseo-pages/best-cnc-guide.html', publishResult });

  assert.equal(decision.live, false);
  assert.equal(decision.fields.generation_status, 'verification_failed');
  assert.match(decision.fields.generation_error, /HTTP 404/);
  // Never the ambiguous 'committed' status for a definitive failure.
  assert.notEqual(decision.fields.generation_status, 'committed');
});

test('stoppedByUser is checked before the definitive check — a result somehow carrying both is treated as a stop, not a verification failure', () => {
  const verify = { live: false, timedOut: false, stoppedByUser: true, definitive: true, attempts: 2, elapsedMs: 9000, lastStatus: 404, detail: 'HTTP 404' };
  const publishResult = { provider: 'vps', filePath: null, message: 'Uploaded via SFTP.' };

  const decision = decidePublishVerificationOutcome({ verify, expectedUrl: 'https://mysite.com/page', publishResult });

  assert.equal(decision.fields.generation_status, 'stopped');
});

test('SCRUM-161: a publish stopped right after its commit reads "stopped" with a note, ready to re-publish', async () => {
  const { stoppedAfterCommitFields } = await import('./publishEntry.js');
  const f = stoppedAfterCommitFields('https://site.example/a', new Date('2026-12-19T00:00:00Z'));
  assert.equal(f.generation_status, 'stopped');
  assert.equal(f.stopped_at_stage, 'publishing');
  assert.equal(f.stopped_by_user, true);
  assert.match(f.generation_error, /saved to GitHub.*Re-publish/);
  assert.equal(f.expected_url, 'https://site.example/a');
});
