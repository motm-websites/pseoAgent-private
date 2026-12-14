import test from 'node:test';
import assert from 'node:assert/strict';
import { checkWebsiteReachable } from './websiteReachability.js';

const okLookup = async () => ({ address: '203.0.113.5', family: 4 });
const okFetch = async (url) => ({ status: 200, url, body: null });
const dnsError = (code) => async () => {
  const err = new Error(`getaddrinfo ${code}`);
  err.code = code;
  throw err;
};

test('accepts a site that resolves and answers', async () => {
  const r = await checkWebsiteReachable('https://example.com/', { lookup: okLookup, fetchImpl: okFetch });
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
});

test('rejects a domain without a real TLD (the missing ".agency" case)', async () => {
  const seen = [];
  const r = await checkWebsiteReachable('https://testify-solutions.forgegrowth/', {
    lookup: async (host) => { seen.push(host); return dnsError('ENOTFOUND')(); },
    fetchImpl: async () => { throw new Error('fetch should not run when DNS fails'); },
  });
  assert.deepEqual(seen, ['testify-solutions.forgegrowth']);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-found');
  assert.match(r.error, /couldn't find a website at testify-solutions\.forgegrowth/);
});

test('a temporary DNS failure says to try again, not that the site does not exist', async () => {
  const r = await checkWebsiteReachable('https://example.com/', { lookup: dnsError('EAI_AGAIN'), fetchImpl: okFetch });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'dns-error');
  assert.match(r.error, /EAI_AGAIN/);
});

test('any HTTP answer counts as reachable, even 403 or 500', async () => {
  for (const status of [403, 404, 500]) {
    const r = await checkWebsiteReachable('https://example.com/', { lookup: okLookup, fetchImpl: async (url) => ({ status, url }) });
    assert.equal(r.ok, true, `status ${status}`);
  }
});

test('no answer at all is rejected, with the underlying cause in the message', async () => {
  const fetchImpl = async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    throw err;
  };
  const r = await checkWebsiteReachable('https://example.com/', { lookup: okLookup, fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unreachable');
  assert.match(r.error, /ECONNREFUSED/);
});

test('an unparseable URL is rejected without any network call', async () => {
  const r = await checkWebsiteReachable('not a url', {
    lookup: async () => { throw new Error('should not look up'); },
    fetchImpl: async () => { throw new Error('should not fetch'); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'invalid');
});
