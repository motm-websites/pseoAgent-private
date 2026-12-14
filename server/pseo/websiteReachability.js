import { promises as dns } from 'node:dns';

// Checks, before a project is created, that its website address points at a
// real site. A typo such as `https://client.forgegrowth` (".agency" left
// off) passes URL parsing, so the project used to be created with an address
// nobody can reach: every later live check then failed with "fetch failed",
// and the URL probe reported "Site is not serving this folder", which sent
// people looking at the wrong problem.
//
// Two steps:
// 1. The host name must resolve in DNS. This is what rejects a domain
//    without a real TLD, or any other mistyped domain.
// 2. The site must answer over HTTP. ANY response counts, even 403 or 500:
//    some sites block bots or are briefly down, and that should not stop a
//    project being created. Only "no answer at all" (refused connection,
//    TLS failure, timeout) is rejected.
//
// Never throws. Returns { ok: true } or { ok: false, reason, error }, where
// `error` is a plain sentence the setup form shows as is.

const FETCH_TIMEOUT_MS = 15000;
const NOT_FOUND_CODES = new Set(['ENOTFOUND', 'ENODATA', 'EAI_NONAME', 'EAI_NODATA']);

function causeOf(err) {
  const cause = err?.cause || err;
  return cause?.code || cause?.name || cause?.message || err?.message || 'unknown error';
}

export async function checkWebsiteReachable(websiteUrl, deps = {}) {
  const lookup = deps.lookup || ((host) => dns.lookup(host));
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? FETCH_TIMEOUT_MS;

  let parsed;
  try {
    parsed = new URL(websiteUrl);
  } catch {
    return { ok: false, reason: 'invalid', error: 'Enter a valid website URL, including https://' };
  }
  const host = parsed.hostname;

  try {
    await lookup(host);
  } catch (err) {
    const code = err?.code || 'unknown';
    if (NOT_FOUND_CODES.has(code)) {
      return {
        ok: false,
        reason: 'not-found',
        error: `We couldn't find a website at ${host}. Check the address for typos, for example a missing ".com" or ".agency" at the end.`,
      };
    }
    return {
      ok: false,
      reason: 'dns-error',
      error: `We couldn't look up ${host} right now (${code}). Check the address, or try again in a few minutes.`,
    };
  }

  try {
    const res = await fetchImpl(parsed.href, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': 'Mozilla/5.0 (pSEO website check)' },
    });
    // Free the connection; the body itself is not needed.
    await res.body?.cancel?.().catch?.(() => {});
    return { ok: true, status: res.status, finalUrl: res.url || parsed.href };
  } catch (err) {
    return {
      ok: false,
      reason: 'unreachable',
      error: `We found ${host} but couldn't load the site (${causeOf(err)}). Check that the address opens in a browser, then try again.`,
    };
  }
}
