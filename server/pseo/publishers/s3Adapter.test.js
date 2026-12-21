import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { encryptCredential } from '../../lib/credentialsCrypto.js';
import {
  verifyS3Target,
  deployToS3Target,
  deleteFromS3Target,
  normalizePrefix,
  s3KeyFor,
  resolveS3PublicUrl,
  validateS3Config,
  checkPageHtml,
} from './s3Adapter.js';
import { SUPPORTED_METHODS, DEPLOYMENT_METHODS, verifyTargetCredentials } from '../publishTargets.js';
import { STANDARD_ADAPTERS, validateAdapterShape } from '../adapterContract.js';
import { projectUsesShell, isStaticPage } from '../siteShell.js';

process.env.CREDENTIALS_ENCRYPTION_KEY ||= crypto.randomBytes(32).toString('hex');

// In-memory S3 stand-in: records every command, enforces IfNoneMatch and
// Content-MD5 the way S3 does.
function fakeS3({ objects = {}, failOn = {}, versioning = 'Enabled' } = {}) {
  const store = new Map(Object.entries(objects));
  const calls = [];
  const awsError = (name, status) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
  const client = {
    async send(cmd) {
      const name = cmd.constructor.name;
      const input = cmd.input;
      calls.push({ name, input });
      if (failOn[name]) throw failOn[name];
      switch (name) {
        case 'HeadBucketCommand':
        case 'ListObjectsV2Command':
          return {};
        case 'GetBucketVersioningCommand':
          return { Status: versioning };
        case 'HeadObjectCommand': {
          const o = store.get(input.Key);
          if (!o) throw awsError('NotFound', 404);
          return { Metadata: o.Metadata || {} };
        }
        case 'PutObjectCommand': {
          if (input.IfNoneMatch === '*' && store.has(input.Key)) throw awsError('PreconditionFailed', 412);
          const md5 = crypto.createHash('md5').update(input.Body).digest('base64');
          if (input.ContentMD5 !== md5) throw awsError('BadDigest', 400);
          store.set(input.Key, { Body: input.Body.toString('utf8'), Metadata: input.Metadata, ContentType: input.ContentType });
          return {};
        }
        case 'DeleteObjectCommand':
          store.delete(input.Key);
          return {};
        default:
          throw new Error(`unexpected ${name}`);
      }
    },
  };
  return { client, store, calls, factory: () => client };
}

const CONFIG = {
  bucket: 'www.example.com',
  region: 'us-east-1',
  accessKeyId: 'AKIAABCDEFGHIJKLMNOP',
  prefix: 'insights',
  pageUrlTemplate: 'https://www.example.com/insights/{slug}.html',
};

const longBody = Array.from({ length: 220 }, (_, i) => `word${i}`).join(' ');
const CONTENT = {
  meta: { title: 'Best CRM for Startups', description: 'A short guide to choosing a CRM for an early stage startup.' },
  sections: [{ heading: 'Why it matters', level: 'h2', bodyHtml: `<p>${longBody}</p>` }],
};
const ENTRY = { id: 'e1', keyword: 'best crm for startups' };

function target(config = CONFIG) {
  return { id: 't1', method: 's3', config, encrypted_credentials: encryptCredential('secret-key') };
}

test('helpers: prefix, key, url', () => {
  assert.equal(normalizePrefix('/insights/'), 'insights');
  assert.equal(normalizePrefix(''), '');
  assert.equal(normalizePrefix('a/../b'), null);
  assert.equal(normalizePrefix('a b'), null);
  assert.equal(s3KeyFor({ prefix: 'insights', slug: 'x', keyStyle: 'html' }), 'insights/x.html');
  assert.equal(s3KeyFor({ prefix: '', slug: 'x', keyStyle: 'index' }), 'x/index.html');
  assert.equal(resolveS3PublicUrl({ pageUrlTemplate: 'https://a.com/{slug}/', slug: 'x' }), 'https://a.com/x/');
  assert.equal(resolveS3PublicUrl({ pageUrlTemplate: 'https://a.com/', slug: 'x' }), null);
});

test('config validation rejects bad input in plain words', () => {
  assert.equal(validateS3Config(CONFIG), null);
  assert.match(validateS3Config({ ...CONFIG, bucket: 'Bad_Bucket' }), /bucket/);
  assert.match(validateS3Config({ ...CONFIG, region: 'mars' }), /region/);
  assert.match(validateS3Config({ ...CONFIG, pageUrlTemplate: 'https://a.com/' }), /\{slug\}/);
  assert.match(validateS3Config({ ...CONFIG, prefix: '../x' }), /Folder/);
});

test('verify: confirms read + write with our own check file and reports versioning', async () => {
  const s3 = fakeS3();
  const res = await verifyS3Target({ config: CONFIG, token: 'secret', clientFactory: s3.factory });
  assert.equal(res.ok, true);
  assert.equal(res.versioning, 'on');
  assert.ok(s3.store.has('insights/.quickseo-connection-check.txt'));
  assert.equal(s3.store.get('insights/.quickseo-connection-check.txt').Metadata.quickseo, '1');
});

test('verify: explains access denied and versioning off', async () => {
  const denied = Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  const res = await verifyS3Target({ config: CONFIG, token: 'secret', clientFactory: fakeS3({ failOn: { PutObjectCommand: denied } }).factory });
  assert.equal(res.ok, false);
  assert.match(res.error, /PutObject/);

  const off = await verifyS3Target({ config: CONFIG, token: 'secret', clientFactory: fakeS3({ versioning: 'Suspended' }).factory });
  assert.equal(off.ok, true);
  assert.match(off.detail, /Versioning is OFF/);
});

test('publish: uploads a checked page with the public URL, tag and MD5', async () => {
  const s3 = fakeS3();
  const res = await deployToS3Target({ target: target(), project: { company_name: 'Example' }, entry: ENTRY, content: CONTENT, clientFactory: s3.factory });
  assert.equal(res.success, true, res.message);
  assert.equal(res.url, 'https://www.example.com/insights/best-crm-for-startups.html');
  assert.equal(res.filePath, 's3://www.example.com/insights/best-crm-for-startups.html');
  const obj = s3.store.get('insights/best-crm-for-startups.html');
  assert.equal(obj.Metadata.quickseo, '1');
  assert.equal(obj.ContentType, 'text/html; charset=utf-8');
  assert.match(obj.Body, /<link rel="canonical" href="https:\/\/www\.example\.com\/insights\/best-crm-for-startups\.html"/);
  const put = s3.calls.find((c) => c.name === 'PutObjectCommand');
  assert.equal(put.input.IfNoneMatch, '*');
});

test('publish: never overwrites a file the client made', async () => {
  const s3 = fakeS3({ objects: { 'insights/best-crm-for-startups.html': { Body: 'theirs', Metadata: {} } } });
  const res = await deployToS3Target({ target: target(), project: {}, entry: ENTRY, content: CONTENT, clientFactory: s3.factory });
  assert.equal(res.success, false);
  assert.match(res.message, /not created by QuickSEO/);
  assert.equal(s3.store.get('insights/best-crm-for-startups.html').Body, 'theirs');
});

test('publish: re-publishing our own page overwrites it', async () => {
  const s3 = fakeS3({ objects: { 'insights/best-crm-for-startups.html': { Body: 'old', Metadata: { quickseo: '1' } } } });
  const res = await deployToS3Target({ target: target(), project: {}, entry: ENTRY, content: CONTENT, clientFactory: s3.factory });
  assert.equal(res.success, true, res.message);
  assert.notEqual(s3.store.get('insights/best-crm-for-startups.html').Body, 'old');
});

test('publish: a broken page is refused before anything is uploaded', async () => {
  const s3 = fakeS3();
  const res = await deployToS3Target({ target: target(), project: {}, entry: ENTRY, content: { meta: { title: 'x' }, sections: [] }, clientFactory: s3.factory });
  assert.equal(res.success, false);
  assert.match(res.message, /safety checks/);
  assert.equal(s3.calls.length, 0);
});

test('publish: index style writes <slug>/index.html', async () => {
  const s3 = fakeS3();
  const config = { ...CONFIG, keyStyle: 'index', pageUrlTemplate: 'https://www.example.com/insights/{slug}/' };
  const res = await deployToS3Target({ target: target(config), project: {}, entry: ENTRY, content: CONTENT, clientFactory: s3.factory });
  assert.equal(res.success, true, res.message);
  assert.ok(s3.store.has('insights/best-crm-for-startups/index.html'));
});

test('checkPageHtml flags rendering bugs', () => {
  const html = `<!DOCTYPE html><html><head><title>T</title><meta name="description" content="d"></head><body><h1>H</h1><p>${longBody} undefined</p><img src="/img/undefined"></body></html>`;
  const problems = checkPageHtml(html);
  assert.ok(problems.some((p) => /undefined/.test(p)));
  assert.ok(problems.some((p) => /Broken link/.test(p)));
});

test('delete: removes only our own page', async () => {
  const s3 = fakeS3({ objects: { 'insights/best-crm-for-startups.html': { Body: 'x', Metadata: { quickseo: '1' } } } });
  assert.equal((await deleteFromS3Target({ target: target(), entry: ENTRY, clientFactory: s3.factory })).success, true);
  assert.equal(s3.store.size, 0);

  const theirs = fakeS3({ objects: { 'insights/best-crm-for-startups.html': { Body: 'x', Metadata: {} } } });
  const res = await deleteFromS3Target({ target: target(), entry: ENTRY, clientFactory: theirs.factory });
  assert.equal(res.success, false);
  assert.equal(theirs.store.size, 1);
});

test('wiring: s3 is a registered deployment method that uses the site shell', async () => {
  assert.ok(SUPPORTED_METHODS.includes('s3'));
  assert.ok(DEPLOYMENT_METHODS.includes('s3'));
  assert.equal(validateAdapterShape(STANDARD_ADAPTERS.s3).ok, true);
  const t = { method: 's3', config: CONFIG };
  assert.equal(projectUsesShell({ deploymentTarget: t }), true);
  assert.equal(isStaticPage({}, { deploymentTarget: t }), true);
  const bad = await verifyTargetCredentials({ method: 's3', config: { ...CONFIG, bucket: '' }, token: 'x' });
  assert.equal(bad.ok, false);
});
