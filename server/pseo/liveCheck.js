// Independent HTTP live-check poller for PSEO external-target publishes
// (CLAUDE.md §16's deployment requirement). A GitHub commit succeeding is
// NOT deployment — for an external publishing target, the client's own
// hosting platform (Vercel/Netlify/Cloudflare Pages/GitHub Pages/anything
// else wired to the same repo) is what actually builds and serves the page,
// on its own schedule, through a mechanism this codebase has no visibility
// into and deliberately does not integrate with (no per-provider API/webhook
// dependency — see CLAUDE.md §16's "hosting platform support" note: this
// must work identically regardless of which host, or none at all, is wired
// up). Instead, this polls the actual public URL with exponential backoff
// until it either responds successfully AND passes a same-page safety check,
// or a bounded timeout elapses. Never throws — every failure mode (network
// error, non-2xx, timeout, homepage-fallback detection) degrades to a
// returned result object, same "describe what happened, don't crash the
// caller" convention as this codebase's other best-effort external calls
// (scrapeWebsite(), researchCompetitors(), etc.).
//
// A confirmed real gap, not a hypothetical: a plain fetch() can only ever
// see ONE static HTML shell for a client-side-routed SPA target — verified
// directly against a real connected repo, where the homepage, a genuinely
// nonexistent path, AND a correctly-registered new PSEO route all returned
// the byte-identical index.html over plain HTTP. The actual routing
// decision (which component renders, including the site's own "not found"
// page) happens entirely in the browser, after the JS bundle executes — a
// plain fetch cannot observe it either way, so it can neither correctly
// confirm nor correctly deny liveness for this class of site on its own.
// renderAndCheckContent() below is the fix: an actual headless-browser
// render, used ONLY as a fallback when the cheap fetch-based check can't
// confirm content on its own — an SSR/static site that already gets a clear
// answer from the fetch check never pays for a browser launch at all, so
// this stays free for the common case and only costs anything on the sites
// that genuinely need it. Generic throughout: nothing here is specific to
// any one site's markup, wording, or framework.

const DEFAULT_TIMEOUT_MS = Number(process.env.PSEO_LIVE_CHECK_TIMEOUT_MS) || 8 * 60 * 1000; // 8 min — within the spec's 5-10 min bound
const INITIAL_DELAY_MS = Number(process.env.PSEO_LIVE_CHECK_INITIAL_DELAY_MS) || 5000;
const MAX_DELAY_MS = Number(process.env.PSEO_LIVE_CHECK_MAX_DELAY_MS) || 45000;
const BACKOFF_FACTOR = 1.7;
const FETCH_TIMEOUT_MS = 15000; // per-attempt guard, independent of the overall polling budget

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Combines the external project's own public domain with the path the
// publishing pipeline actually wrote content to — NEVER a different/invented
// domain (CLAUDE.md §16: "Do NOT invent a different domain. Use the route
// returned by the rendering/publishing pipeline and combine it with the
// verified external project's public domain"). `publishedPath` is whatever
// the connected publisher (e.g. publishers/githubTargetPublisher.js) reports
// as the real committed file's path — this function never guesses one.
export function deriveExpectedLiveUrl(sourceUrl, publishedPath) {
  if (!sourceUrl || !publishedPath) return null;
  let base;
  try {
    base = new URL(sourceUrl);
  } catch {
    return null;
  }
  const path = publishedPath.startsWith('/') ? publishedPath : `/${publishedPath}`;
  return `${base.protocol}//${base.host}${path}`;
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: controller.signal });
    const text = await res.text().catch(() => '');
    return { res, text };
  } finally {
    clearTimeout(timer);
  }
}

// Safety gate (CLAUDE.md §16: "before marking an entry live, verify the
// returned page actually corresponds to the generated PSEO page... If the
// domain redirects every unknown route to the homepage, DO NOT mark the
// page live"). Compared by pathname only (query/hash never matter here); a
// response landing back at "/" for a request that was NOT for "/" is the
// textbook symptom of an SPA/host falling back to its default route for an
// unrecognized path — never mistaken for a real deploy of this page.
function looksLikeHomepageFallback({ requestedUrl, finalUrl }) {
  try {
    const reqPath = new URL(requestedUrl).pathname.replace(/\/+$/, '') || '/';
    const finalPath = new URL(finalUrl).pathname.replace(/\/+$/, '') || '/';
    if (reqPath === '/') return false; // the homepage itself was requested — nothing to compare against
    return finalPath === '/';
  } catch {
    return false;
  }
}

// `expectedMarkers`: any of these strings found (case-insensitive) in the
// response body is treated as confirmation this really is the generated
// page, not some other 2xx content (a generic host default page, a
// half-built placeholder, etc.). Returns null (not false) when there are no
// markers to check at all — callers treat that as "inconclusive," not a
// rejection, since not every publisher can supply one.
function bodyContainsAnyMarker(bodyText, expectedMarkers) {
  const markers = (expectedMarkers || []).filter(Boolean);
  if (!markers.length) return null;
  const haystack = String(bodyText || '').toLowerCase();
  return markers.some((m) => haystack.includes(String(m).toLowerCase()));
}

// Generic "does this look like the site's own not-found page" signal — not
// tied to any one site's exact copy. A real site's rendered not-found page
// was confirmed to read "404 Page Not Found" / "Did you forget to add the
// page to the router?", but hardcoding that exact string would only ever
// match this one site. "404" and "not found" co-occurring anywhere in the
// rendered text is a common-enough convention across real not-found pages
// to use as a generic negative signal, without assuming any site's specific
// wording, layout, or framework.
function looksLikeRenderedNotFound(bodyText) {
  const text = String(bodyText || '');
  return /\b404\b/.test(text) && /not\s+found/i.test(text);
}

// Classifies a single attempt's failure as DEFINITIVE (the target
// structurally cannot be live at this URL — continuing to retry the exact
// same request is very unlikely to ever help) vs. everything else, which
// stays TRANSIENT and keeps retrying exactly as before. Deliberately narrow:
// a real HTTP 404 from the origin server, or a client-side router rendering
// its own not-found page (looksLikeRenderedNotFound(), already existed,
// previously only used for message text) — never a 5xx, a network error, an
// ambiguous homepage-fallback, or a bare marker-mismatch (those all stay
// transient, since a missing/failed content marker alone doesn't prove the
// route itself is wrong). Returns a short string kind or null.
function classifyDefiniteFailure({ status, notFoundRendered }) {
  if (status === 404) return 'http-404';
  if (notFoundRendered) return 'client-routing-not-found';
  return null;
}

// Launched lazily and reused across every verifyPageLive() call/attempt in
// this process — a real browser is comparatively expensive to start
// (hundreds of ms to a few seconds), so paying that cost once per process
// (not once per attempt, and not once per publish) is what keeps this
// affordable. Never explicitly closed — same "long-lived for this process's
// lifetime" convention as buildPoller.js's in-memory poll registry
// (CLAUDE.md §7); the OS reclaims it when the server process exits.
let browserPromise = null;
async function getBrowser() {
  if (!browserPromise) {
    browserPromise = import('playwright')
      .then(({ chromium }) => chromium.launch())
      .catch((err) => {
        browserPromise = null; // don't cache a permanent failure — let the next call retry
        throw err;
      });
  }
  return browserPromise;
}

// The actual JS-execution check for a client-rendered SPA (see this
// module's own header comment for why a plain fetch can't do this at all).
// Only ever called when the cheap fetch-based check in verifyPageLive()
// couldn't confirm content on its own. Never throws — a failure here
// (browser unavailable, page crashed, navigation timed out) degrades to
// `{ ok: false, reason }`, which the caller treats as "not confirmed yet,"
// same as every other soft failure in this module — a missing/broken
// browser must never crash a publish, only make this one extra signal
// unavailable.
async function renderAndCheckContent({ url, expectedMarkers, timeoutMs = 20000 }) {
  let browser;
  try {
    browser = await getBrowser();
  } catch (err) {
    return { ok: false, reason: `headless browser unavailable: ${err.message}` };
  }

  let page;
  try {
    page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs });
    await page.waitForTimeout(800); // let client-side routing/animation settle after navigation resolves
    const bodyText = await page.evaluate(() => document.body.innerText);

    if (looksLikeRenderedNotFound(bodyText)) {
      return { ok: false, reason: 'rendered page shows a not-found page (client-side routing did not match this route)', notFound: true };
    }
    const markers = (expectedMarkers || []).filter(Boolean);
    if (markers.length) {
      const lower = bodyText.toLowerCase();
      if (!markers.some((m) => lower.includes(String(m).toLowerCase()))) {
        return { ok: false, reason: 'rendered page did not contain any recognizable content from the generated page' };
      }
    }
    return { ok: true, reason: 'rendered content confirmed via headless browser' };
  } catch (err) {
    return { ok: false, reason: `headless render check failed: ${err.message}` };
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

// Polls `url` with exponential backoff until it responds successfully AND
// passes the safety checks above, or `timeoutMs` elapses. Every attempt is
// logged with entryId/url/attempt/status/elapsed (CLAUDE.md §16 item 8).
// Never throws.
// SCRUM-159: "network error: fetch failed" alone says nothing. When the
// host can't even be found or connected to, say so plainly: the page isn't
// missing, the website address can't be reached.
const HOST_NOT_FOUND = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENODATA', 'EAI_NONAME']);
const HOST_UNREACHABLE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT']);
export function networkErrorReason(err, url) {
  const code = err?.cause?.code || err?.code || '';
  let host = '';
  try {
    host = new URL(url).host;
  } catch {}
  if (HOST_NOT_FOUND.has(code)) return `network error: ${host || 'the site'} does not exist (${code}) — check the project's website address`;
  if (HOST_UNREACHABLE.has(code)) return `network error: could not connect to ${host || 'the site'} (${code}) — the site may be down or the website address wrong`;
  return `network error: ${err?.message || 'unknown'}${code ? ` (${code})` : ''}`;
}

export async function verifyPageLive({
  url,
  entryId,
  homepageUrl,
  expectedMarkers = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  logTag = '[pseo:live-check]',
  shouldStop = () => false,
  // The site rebuilds itself after our commit (its own GitHub Action, Vercel,
  // ...): a 404 only means "not built yet", so keep checking for the whole
  // timeout instead of giving up after two 404s.
  waitForRebuild = false,
}) {
  if (!url) {
    return { live: false, timedOut: false, attempts: 0, elapsedMs: 0, lastStatus: null, detail: 'No URL to check (missing source_url or published path)' };
  }

  const start = Date.now();
  let attempt = 0;
  let delay = INITIAL_DELAY_MS;
  let lastStatus = null;
  let lastReason = null;
  // Tracks the SAME definitive-failure classification across consecutive
  // attempts — requiring it to reproduce twice (not just once) before
  // treating it as truly non-retryable, so a single early flake (e.g. a
  // fresh deploy's edge cache not yet warm, returning a transient 404) is
  // never mistaken for a permanent problem. Reset to null/0 the moment a
  // DIFFERENT (or no) classification shows up on any attempt.
  let consecutiveDefiniteKind = null;
  let consecutiveDefiniteCount = 0;
  // Live-testing finding: a real timeout ("committed but not confirmed
  // live") gave no way to tell WHY without guessing — a wrong-URL bug, a
  // stale cache/CDN response, a WAF/bot-challenge page, and a genuine
  // moderation hold all produce the identical "no recognizable content"
  // message. Captured on every attempt (cheap — already-fetched text, no
  // extra request) but only ever logged once, on the FINAL failed attempt,
  // to avoid spamming a log line per retry. Server-log-only, deliberately
  // not added to the DB-persisted generation_error/UI — keeps that message
  // concise; this is for diagnosing a stuck run from the server logs.
  let lastBodySnippet = null;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    // Checked once per iteration, right before starting the next attempt —
    // this can only interrupt BETWEEN attempts (an in-flight fetch/render
    // still runs to completion), never mid-request.
    if (shouldStop()) {
      return {
        live: false,
        timedOut: false,
        stoppedByUser: true,
        attempts: attempt,
        elapsedMs: Date.now() - start,
        lastStatus,
        detail: 'Verification stopped by user request',
      };
    }

    attempt++;
    let status = null;
    let reason = null;
    let ok = false;
    let notFoundRendered = false;

    try {
      const { res, text } = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
      status = res.status;
      if (text) lastBodySnippet = String(text).replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!res.ok) {
        reason = `HTTP ${status}`;
      } else if (looksLikeHomepageFallback({ requestedUrl: url, finalUrl: res.url || url })) {
        // A literal HTTP-level redirect back to "/" — still worth a render
        // check before giving up: some hosts genuinely redirect, but this
        // codebase has also confirmed a real site that serves the SAME
        // shell everywhere with NO redirect at all, which this branch
        // wouldn't even catch — that case is handled by the marker-mismatch
        // branch below instead.
        const rendered = await renderAndCheckContent({ url, expectedMarkers });
        if (rendered.ok) {
          ok = true;
          reason = 'rendered content confirmed (HTTP layer looked like a homepage redirect)';
        } else {
          reason = `response resolved to the site homepage at the HTTP layer, and ${rendered.reason}`;
          notFoundRendered = Boolean(rendered.notFound);
        }
      } else {
        const markerHit = bodyContainsAnyMarker(text, expectedMarkers);
        if (markerHit === false) {
          // The static HTML body didn't confirm it — for a client-rendered
          // SPA this is the NORMAL case (every route serves the same
          // static shell over plain HTTP; see this module's header
          // comment), not necessarily a real failure. Escalate to an
          // actual headless render before concluding this attempt failed —
          // this is what makes this check correct for that class of site,
          // not just for SSR/static ones.
          const rendered = await renderAndCheckContent({ url, expectedMarkers });
          if (rendered.ok) {
            ok = true;
            reason = 'rendered content confirmed (static HTML body had none — client-rendered page)';
          } else {
            reason = rendered.reason;
            notFoundRendered = Boolean(rendered.notFound);
          }
        } else {
          ok = true;
          reason = markerHit === true ? 'content marker matched' : 'HTTP 200 (no content marker available to check)';
        }
      }
    } catch (err) {
      status = null;
      reason = networkErrorReason(err, url);
    }

    const elapsed = Date.now() - start;
    console.log(`${logTag} entryId=${entryId || '(none)'} url=${url} attempt=${attempt} status=${status ?? 'n/a'} elapsedMs=${elapsed} result=${ok ? 'LIVE' : reason}`);

    lastStatus = status;
    lastReason = reason;

    if (ok) {
      return { live: true, timedOut: false, attempts: attempt, elapsedMs: elapsed, lastStatus: status, detail: reason };
    }

    // Definitive-failure classification — see classifyDefiniteFailure()'s
    // own comment for exactly what counts. Requires the SAME classification
    // on two CONSECUTIVE attempts before exiting early, so a single flaky
    // 404 (e.g. right after a fresh deploy, before an edge cache has
    // updated) still gets one normal retry like every other transient
    // failure — only a REPRODUCED definitive signal short-circuits the rest
    // of the (otherwise up-to-8-minute) retry budget.
    const definiteKind = classifyDefiniteFailure({ status, notFoundRendered });
    if (definiteKind && definiteKind === consecutiveDefiniteKind) {
      consecutiveDefiniteCount++;
    } else {
      consecutiveDefiniteKind = definiteKind;
      consecutiveDefiniteCount = definiteKind ? 1 : 0;
    }
    if (consecutiveDefiniteCount >= 2 && !waitForRebuild) {
      console.log(`${logTag} entryId=${entryId || '(none)'} definitive failure reproduced (${definiteKind}) on attempt ${attempt} — stopping verification early instead of exhausting the full retry budget`);
      return {
        live: false,
        timedOut: false,
        definitive: true,
        attempts: attempt,
        elapsedMs: elapsed,
        lastStatus,
        detail: reason,
      };
    }

    if (elapsed >= timeoutMs) {
      // Diagnostic-only — helps distinguish a wrong URL, a stale cache/CDN
      // response, a WAF/bot-challenge page, or a genuine moderation hold
      // without guessing, next time this happens. Logged once here (not on
      // every attempt) specifically to avoid log spam.
      console.log(`${logTag} entryId=${entryId || '(none)'} FINAL FAILED ATTEMPT body snippet: ${lastBodySnippet || '(no body captured — network error on final attempt)'}`);
      return {
        live: false,
        timedOut: true,
        attempts: attempt,
        elapsedMs: elapsed,
        lastStatus,
        detail: `Timed out after ${attempt} attempt(s) over ${Math.round(elapsed / 1000)}s — last result: ${lastReason}`,
      };
    }

    const remaining = timeoutMs - elapsed;
    const waitMs = Math.min(delay, remaining);
    await sleep(waitMs);
    delay = Math.min(delay * BACKOFF_FACTOR, MAX_DELAY_MS);
  }
}

// The delete feature's own live-verification requirement — the mirror image
// of verifyPageLive() above, confirming a URL that previously served a PSEO
// page no longer does. Deliberately NOT an up-to-8-minute poll like that
// function: a delete's UI response should stay reasonably fast, and "the
// removal hasn't propagated to the live site yet" (e.g. an external host's
// own CI/CD hasn't redeployed from the removal commit yet) is reported as
// an honest, distinct outcome (`removed: false, pending: true`) rather than
// blocking the request for minutes. A small, bounded number of quick
// attempts absorbs ordinary transient flakiness without pretending to
// guarantee eventual removal the way the publish-side check guarantees
// eventual liveness. Reuses the exact same fetch/marker/headless-render
// primitives verifyPageLive() itself uses — never a second, parallel
// "is this page really there" implementation.
const REMOVAL_CHECK_ATTEMPTS = 2;
const REMOVAL_CHECK_DELAY_MS = 3000;

export async function verifyPageRemoved({ url, entryId, expectedMarkers = [], logTag = '[pseo:live-check]' }) {
  if (!url) {
    return { removed: null, detail: 'No URL to check (nothing was ever recorded as live for this entry)' };
  }

  for (let attempt = 1; attempt <= REMOVAL_CHECK_ATTEMPTS; attempt++) {
    try {
      const { res, text } = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
      const status = res.status;

      if (status === 404 || status === 410) {
        console.log(`${logTag} entryId=${entryId || '(none)'} removal-check url=${url} attempt=${attempt} status=${status} result=REMOVED`);
        return { removed: true, detail: `HTTP ${status}` };
      }

      if (res.ok) {
        const markerHit = bodyContainsAnyMarker(text, expectedMarkers);
        if (markerHit === false) {
          // The static body no longer shows the old page's own markers —
          // for a client-rendered SPA this alone is inconclusive (the same
          // ambiguity verifyPageLive() documents: every route can serve an
          // identical static shell), so escalate to an actual headless
          // render before concluding the page is really gone.
          const rendered = await renderAndCheckContent({ url, expectedMarkers });
          if (!rendered.ok) {
            console.log(`${logTag} entryId=${entryId || '(none)'} removal-check url=${url} attempt=${attempt} result=REMOVED (rendered check found no content markers)`);
            return { removed: true, detail: rendered.reason };
          }
        } else if (markerHit === true) {
          console.log(`${logTag} entryId=${entryId || '(none)'} removal-check url=${url} attempt=${attempt} status=${status} result=STILL_LIVE`);
          if (attempt < REMOVAL_CHECK_ATTEMPTS) {
            await sleep(REMOVAL_CHECK_DELAY_MS);
            continue;
          }
          return { removed: false, detail: 'The page still appears to be live at this URL' };
        }
        // markerHit === null (no markers available to check at all) is
        // inconclusive on its own — falls through to another attempt/the
        // final "pending" outcome below, same as a caught network error.
      }
    } catch (err) {
      console.log(`${logTag} entryId=${entryId || '(none)'} removal-check url=${url} attempt=${attempt} network error: ${err.message}`);
    }
    if (attempt < REMOVAL_CHECK_ATTEMPTS) await sleep(REMOVAL_CHECK_DELAY_MS);
  }

  return {
    removed: false,
    pending: true,
    detail:
      "Could not confirm the page is no longer live within this check — it may still be propagating through the hosting platform's own deployment (e.g. connected CI/CD has not redeployed from the removal commit yet)",
  };
}
