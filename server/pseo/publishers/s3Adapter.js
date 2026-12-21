import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import {
  S3Client,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
} from '@aws-sdk/client-s3';
import { CloudFrontClient, GetDistributionCommand, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { decryptCredential } from '../../lib/credentialsCrypto.js';
import { slugifyForFile, renderStaticHtmlPage } from '../staticPageRenderer.js';
import { shellCssFiles } from '../siteShell.js';
import { runExclusiveForProject } from '../../lib/githubSync.js';

// Deployment adapter: a client's static website served from their own S3
// bucket (S3 website hosting or CloudFront in front of S3). Works for any
// static site, whatever built it, because what sits in the bucket is always
// finished HTML/CSS/JS.
//
// We normally have NO access to the client's bucket to fix things by hand,
// so this adapter is deliberately strict:
//   - Pages are wrapped in the client's own captured header/footer/CSS
//     (siteShell.js), same as VPS SFTP pages.
//   - Every page is checked before upload (checkPageHtml) and refused if it
//     is structurally broken.
//   - It NEVER overwrites a file it did not create: every object we write is
//     tagged with x-amz-meta-quickseo=1. An existing object without that tag
//     is refused; a brand-new object is written with If-None-Match: * so a
//     file created in between can't be clobbered either.
//   - Uploads carry Content-MD5, so S3 rejects a corrupted body.
//   - Writes are serialized per connection.
//   - Live verification stays centralized in liveCheck.js: this adapter only
//     reports the page's public URL (from pageUrlTemplate).
//
// CloudFront (optional, config.cloudfrontDistributionId): checked on
// connect (GetDistribution), and the page's paths are invalidated after
// every upload and delete so visitors and the live check see the new copy.
// When the distribution reads the bucket through the S3 REST endpoint (not
// the S3 website endpoint), CloudFront cannot turn "/slug/" into
// "slug/index.html" or "/slug" into "slug.html" — so we also write a copy at
// the exact key the URL asks for.
//
// config: { bucket, region, accessKeyId, prefix?, pageUrlTemplate, keyStyle?,
//           cloudfrontDistributionId?, cloudfront? (saved by verify) }
//   prefix      folder inside the bucket, e.g. "insights" (optional)
//   keyStyle    'html'  -> <prefix>/<slug>.html        (default)
//               'index' -> <prefix>/<slug>/index.html  (for /slug/ URLs)
// token: the IAM secret access key (stored encrypted).

const LOG = '[pseo:publish:s3-target]';
const OWNER_TAG = 'quickseo';
const CHECK_KEY = '.quickseo-connection-check.txt';
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
const PREFIX_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function defaultS3ClientFactory(config, secretAccessKey) {
  return new S3Client({
    region: config.region,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey },
    maxAttempts: 4,
  });
}

export function defaultCloudFrontClientFactory(config, secretAccessKey) {
  return new CloudFrontClient({ region: 'us-east-1', credentials: { accessKeyId: config.accessKeyId, secretAccessKey }, maxAttempts: 4 });
}

// What the distribution in front of the bucket does. originType: 'website'
// (S3 website endpoint, resolves index.html) or 'rest' (plain S3, does not).
export function describeDistribution(distribution, bucket) {
  const cfg = distribution?.DistributionConfig || {};
  const origins = cfg.Origins?.Items || [];
  const origin = origins.find((o) => String(o.DomainName || '').toLowerCase().startsWith(`${bucket.toLowerCase()}.s3`)) || null;
  const domain = String(origin?.DomainName || '').toLowerCase();
  return {
    domainName: distribution?.DomainName || null,
    aliases: cfg.Aliases?.Items || [],
    originFound: Boolean(origin),
    originType: domain.includes('.s3-website') ? 'website' : 'rest',
    originPath: String(origin?.OriginPath || '').replace(/^\/+|\/+$/g, ''),
    defaultRootObject: cfg.DefaultRootObject || null,
  };
}

// The S3 key CloudFront fetches for a public URL (REST origin: the path
// as-is, under the origin path).
export function urlKeyFor(pageUrl, originPath = '') {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(pageUrl).pathname);
  } catch {
    return null;
  }
  const rel = pathname.replace(/^\/+/, '');
  if (!rel) return null;
  return originPath ? `${originPath}/${rel}` : rel;
}

// URL paths to clear from the CloudFront cache for one page.
export function invalidationPaths(pageUrl) {
  let pathname;
  try {
    pathname = new URL(pageUrl).pathname;
  } catch {
    return [];
  }
  const paths = new Set([pathname]);
  if (pathname.endsWith('/')) {
    paths.add(pathname.replace(/\/+$/, '') || '/');
    paths.add(`${pathname}index.html`);
  } else if (!/\.[a-z0-9]+$/i.test(pathname)) {
    paths.add(`${pathname}/`);
    paths.add(`${pathname}.html`);
  }
  return [...paths];
}

async function invalidate(cf, distributionId, paths) {
  if (!cf || !distributionId || !paths.length) return { ok: true, skipped: true };
  try {
    const res = await cf.send(
      new CreateInvalidationCommand({
        DistributionId: distributionId,
        InvalidationBatch: { CallerReference: `quickseo-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`, Paths: { Quantity: paths.length, Items: paths } },
      })
    );
    return { ok: true, id: res?.Invalidation?.Id || null };
  } catch (err) {
    return { ok: false, error: describeAwsError(err) };
  }
}

// "insights/", "/insights", " blog/posts " -> "insights", "blog/posts". Empty
// means the bucket root. Returns null for anything unsafe (.., odd chars).
export function normalizePrefix(prefix) {
  const raw = String(prefix ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!raw) return '';
  const parts = raw.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || !PREFIX_SEGMENT_RE.test(p))) return null;
  return parts.join('/');
}

export function s3KeyFor({ prefix, slug, keyStyle }) {
  const dir = prefix ? `${prefix}/` : '';
  return keyStyle === 'index' ? `${dir}${slug}/index.html` : `${dir}${slug}.html`;
}

export function resolveS3PublicUrl({ pageUrlTemplate, slug }) {
  if (!pageUrlTemplate || !slug || !String(pageUrlTemplate).includes('{slug}')) return null;
  return pageUrlTemplate.split('{slug}').join(slug);
}

// Config problems, in plain words; null when the config is usable.
export function validateS3Config(config = {}) {
  if (!config.bucket || !BUCKET_RE.test(config.bucket)) return 'A valid S3 bucket name is required (lowercase letters, numbers, dots and hyphens).';
  if (!config.region || !REGION_RE.test(config.region)) return 'A valid AWS region is required, e.g. "us-east-1" or "ap-south-1".';
  if (!config.accessKeyId || !/^[A-Z0-9]{16,128}$/.test(config.accessKeyId)) return 'A valid AWS access key ID is required (starts with AKIA…).';
  if (normalizePrefix(config.prefix) === null) return `Folder "${config.prefix}" is not valid. Use letters, numbers, "-", "_" or ".", separated by "/".`;
  if (config.keyStyle && !['html', 'index'].includes(config.keyStyle)) return 'File style must be "html" or "index".';
  const template = config.pageUrlTemplate;
  if (!template) return 'Page URL template is required, e.g. "https://example.com/insights/{slug}". It is how we confirm each page is really live.';
  if (!template.includes('{slug}')) return `Page URL template ("${template}") must contain {slug}, otherwise every page would point at the same URL.`;
  let parsed;
  try {
    parsed = new URL(template.split('{slug}').join('test-page'));
  } catch {
    return `Page URL template ("${template}") is not a valid URL.`;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return 'Page URL template must start with https://';
  if (config.cloudfrontDistributionId && !/^[A-Z0-9]{8,20}$/.test(config.cloudfrontDistributionId)) return 'CloudFront distribution ID looks wrong (it is like "E1ABCDEF2GHIJK").';
  return null;
}

// Structural checks on the final HTML, run before anything is uploaded.
// Returns a list of problems; empty means safe to upload.
export function checkPageHtml(html, { canonicalUrl } = {}) {
  const problems = [];
  if (typeof html !== 'string' || html.length < 500) return ['Page HTML is empty or far too short'];
  if (!/^\s*<!doctype html>/i.test(html)) problems.push('Missing <!DOCTYPE html>');
  if (!/<\/html>\s*$/i.test(html)) problems.push('HTML is cut off (no closing </html>)');
  const $ = cheerio.load(html);
  if (!$('head').length || !$('body').length) problems.push('Missing <head> or <body>');
  if (!$('title').first().text().trim()) problems.push('Missing <title>');
  if (!$('meta[name="description"]').attr('content')?.trim()) problems.push('Missing meta description');
  // At least one: the client's own header may legitimately carry an <h1> too.
  if (!$('h1').first().text().trim()) problems.push('Missing <h1> heading');
  if (canonicalUrl) {
    const canonical = $('link[rel="canonical"]').attr('href');
    if (canonical !== canonicalUrl) problems.push(`Canonical tag "${canonical || '(none)'}" does not match the page URL ${canonicalUrl}`);
  }
  const words = $('body').text().split(/\s+/).filter(Boolean).length;
  if (words < 150) problems.push(`Page body has only ${words} words`);
  const visible = $('body').text();
  for (const bad of ['undefined', '[object Object]', '{{', 'NaN%']) {
    if (visible.includes(bad)) problems.push(`Page text contains "${bad}" (a rendering bug)`);
  }
  $('a[href], img[src], link[href], script[src]').each((_, el) => {
    const ref = $(el).attr('href') ?? $(el).attr('src');
    if (/^\s*(undefined|null|\[object)/i.test(ref || '') || /\/(undefined|null)(\/|$)/.test(ref || '')) {
      problems.push(`Broken link or asset: ${ref}`);
    }
  });
  return [...new Set(problems)];
}

function errorStatus(err) {
  return err?.$metadata?.httpStatusCode ?? null;
}

function describeAwsError(err) {
  const status = errorStatus(err);
  const name = err?.name || err?.Code || 'Error';
  if (name === 'InvalidAccessKeyId') return 'AWS does not recognise this access key ID';
  if (name === 'SignatureDoesNotMatch') return 'The secret access key does not match the access key ID';
  if (status === 403 || name === 'AccessDenied') return `Access denied (${name}). Check the IAM policy allows s3:ListBucket, s3:GetObject and s3:PutObject on this bucket`;
  if (status === 404 || name === 'NoSuchBucket' || name === 'NotFound') return 'Bucket not found';
  if (status === 301 || name === 'PermanentRedirect') return 'The bucket is in a different region than the one entered';
  return `${name}${err?.message && err.message !== name ? `: ${err.message}` : ''}`;
}

// Who owns the object at `key`: 'none' (no object), 'ours' (tagged by us) or
// 'theirs'. Throws on any other error, so we never write blind.
export async function objectOwner(client, bucket, key) {
  try {
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return head?.Metadata?.[OWNER_TAG] === '1' ? 'ours' : 'theirs';
  } catch (err) {
    if (errorStatus(err) === 404 || err?.name === 'NotFound' || err?.name === 'NoSuchKey') return 'none';
    throw err;
  }
}

// Writes one object, never over a file the client made.
export async function safePut(client, { bucket, key, body, contentType, cacheControl, entryId }) {
  const owner = await objectOwner(client, bucket, key);
  if (owner === 'theirs') {
    const err = new Error(`"${key}" already exists in the bucket and was not created by QuickSEO. Refusing to overwrite the client's file. Use a different folder or slug.`);
    err.code = 'NOT_OURS';
    throw err;
  }
  const buf = Buffer.from(body, 'utf8');
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: buf,
      ContentType: contentType,
      CacheControl: cacheControl,
      ContentMD5: crypto.createHash('md5').update(buf).digest('base64'),
      Metadata: { [OWNER_TAG]: '1', ...(entryId ? { 'quickseo-entry': String(entryId) } : {}) },
      // A new object must still not exist at write time (closes the gap
      // between the HEAD above and this PUT).
      ...(owner === 'none' ? { IfNoneMatch: '*' } : {}),
    })
  );
}

export async function verifyS3Target({ config = {}, token, clientFactory = defaultS3ClientFactory, cfClientFactory = defaultCloudFrontClientFactory }) {
  const problem = validateS3Config(config);
  if (problem) return { ok: false, error: problem };
  if (!token) return { ok: false, error: 'The AWS secret access key is required' };

  const client = clientFactory(config, token);
  const prefix = normalizePrefix(config.prefix);
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
  } catch (err) {
    return { ok: false, error: `Could not open bucket "${config.bucket}": ${describeAwsError(err)}` };
  }
  try {
    await client.send(new ListObjectsV2Command({ Bucket: config.bucket, Prefix: prefix ? `${prefix}/` : undefined, MaxKeys: 1 }));
  } catch (err) {
    return { ok: false, error: `Cannot list the bucket (s3:ListBucket is needed so we never overwrite an existing page): ${describeAwsError(err)}` };
  }
  // Prove write access with our own small file (safePut never touches a
  // client file). It is left in place and rewritten on each check.
  const checkKey = prefix ? `${prefix}/${CHECK_KEY}` : CHECK_KEY;
  try {
    await safePut(client, {
      bucket: config.bucket,
      key: checkKey,
      body: `QuickSEO connection check ${new Date().toISOString()}\n`,
      contentType: 'text/plain; charset=utf-8',
      cacheControl: 'no-store',
    });
  } catch (err) {
    return { ok: false, error: `Cannot write to the bucket (s3:PutObject is needed): ${err.code === 'NOT_OURS' ? err.message : describeAwsError(err)}` };
  }

  let versioning = 'unknown';
  try {
    const v = await client.send(new GetBucketVersioningCommand({ Bucket: config.bucket }));
    versioning = v?.Status === 'Enabled' ? 'on' : 'off';
  } catch {
    // s3:GetBucketVersioning is optional; we only report it.
  }
  // CloudFront: confirm we can see the distribution, that it serves this
  // bucket, and how it reads it (saved as config.cloudfront).
  let cloudfront = null;
  let cloudfrontNote = '';
  if (config.cloudfrontDistributionId) {
    let dist;
    try {
      dist = (await cfClientFactory(config, token).send(new GetDistributionCommand({ Id: config.cloudfrontDistributionId })))?.Distribution;
    } catch (err) {
      return { ok: false, error: `Cannot read CloudFront distribution ${config.cloudfrontDistributionId} (cloudfront:GetDistribution is needed): ${describeAwsError(err)}` };
    }
    cloudfront = describeDistribution(dist, config.bucket);
    if (!cloudfront.originFound) {
      return { ok: false, error: `CloudFront distribution ${config.cloudfrontDistributionId} does not serve bucket "${config.bucket}". Check the distribution ID.` };
    }
    const host = new URL(config.pageUrlTemplate.split('{slug}').join('x')).hostname.toLowerCase();
    const servesHost = [cloudfront.domainName, ...cloudfront.aliases].filter(Boolean).some((h) => h.toLowerCase() === host);
    if (!servesHost) {
      return { ok: false, error: `The page URL host "${host}" is not one of this distribution's domains (${[cloudfront.domainName, ...cloudfront.aliases].join(', ')}). Use the site's real address in the page URL template.` };
    }
    if (prefix && cloudfront.originPath && !`${prefix}/`.startsWith(`${cloudfront.originPath}/`)) {
      return { ok: false, error: `CloudFront reads the bucket from the folder "/${cloudfront.originPath}", but pages would go to "${prefix}/". Put the pages folder inside "${cloudfront.originPath}/".` };
    }
    cloudfrontNote = `CloudFront ${config.cloudfrontDistributionId} found (${cloudfront.originType === 'website' ? 'S3 website origin' : 'S3 REST origin: we also write a copy at the exact URL path'}); its cache is cleared after each publish.`;
  }

  const versioningNote =
    versioning === 'on' ? 'Versioning is on, so every upload can be rolled back.' : versioning === 'off' ? 'Versioning is OFF: ask the client to turn it on so any upload can be rolled back.' : '';
  return {
    ok: true,
    versioning,
    configPatch: { cloudfront },
    detail: `Connected to s3://${config.bucket}${prefix ? `/${prefix}` : ''} (${config.region}). Read and write confirmed. ${cloudfrontNote} ${versioningNote}`.replace(/\s+/g, ' ').trim(),
  };
}

// The extra key a REST-origin CloudFront needs for this page URL, or null.
function aliasKeyFor(config, pageUrl, key) {
  const cf = config.cloudfront;
  if (!config.cloudfrontDistributionId || !cf || cf.originType !== 'rest') return null;
  const urlKey = urlKeyFor(pageUrl, cf.originPath);
  return urlKey && urlKey !== key ? urlKey : null;
}

export async function deployToS3Target({ target, project, entry, content, siteProfile, clientFactory = defaultS3ClientFactory, cfClientFactory = defaultCloudFrontClientFactory }) {
  const config = target.config || {};
  const fail = (message) => ({ success: false, provider: 's3', deploymentId: null, url: null, message });

  const problem = validateS3Config(config);
  if (problem) return fail(`S3 connection is not set up correctly: ${problem} Fix it under Manage connections.`);
  let token;
  try {
    token = decryptCredential(target.encrypted_credentials);
  } catch (err) {
    return fail(`Could not read the saved AWS key: ${err.message}`);
  }

  const prefix = normalizePrefix(config.prefix);
  const slug = slugifyForFile(entry?.keyword || content?.meta?.title || 'page');
  if (!slug) return fail('Could not make a file name for this page');
  const key = s3KeyFor({ prefix, slug, keyStyle: config.keyStyle });
  const pageUrl = resolveS3PublicUrl({ pageUrlTemplate: config.pageUrlTemplate, slug });

  // The client's own header/footer/CSS (captured from their live site).
  const shell = siteProfile?.siteShell || null;
  const cssFiles = shell ? shellCssFiles(shell, '') : [];
  const shellDir = prefix ? `${prefix}/_shell` : '_shell';
  // _shell/ sits in the same folder as the pages: the template's URL up to {slug}.
  const folderUrl = config.pageUrlTemplate.slice(0, config.pageUrlTemplate.indexOf('{slug}'));
  const shellCssHref = cssFiles.length ? (name) => new URL(`_shell/${name}`, folderUrl).href : null;
  const { html } = renderStaticHtmlPage({ content, entry, siteProfile, companyName: project?.company_name, canonicalUrl: pageUrl, shellCssHref });

  const problems = checkPageHtml(html, { canonicalUrl: pageUrl });
  if (problems.length) {
    console.warn(`${LOG} page failed pre-upload checks — key=${key}: ${problems.join('; ')}`);
    return fail(`Not uploaded: the page failed safety checks (${problems.join('; ')}). Nothing was changed in the bucket.`);
  }

  const client = clientFactory(config, token);
  const upload = async () => {
    // CSS first, so the page never goes up pointing at missing files.
    for (const f of cssFiles) {
      await safePut(client, { bucket: config.bucket, key: `${shellDir}/${f.name}`, body: f.content, contentType: 'text/css; charset=utf-8', cacheControl: 'public, max-age=31536000, immutable' });
    }
    await safePut(client, { bucket: config.bucket, key, body: html, contentType: 'text/html; charset=utf-8', cacheControl: 'public, max-age=300', entryId: entry?.id });
    if (aliasKey) {
      await safePut(client, { bucket: config.bucket, key: aliasKey, body: html, contentType: 'text/html; charset=utf-8', cacheControl: 'public, max-age=300', entryId: entry?.id });
    }
  };
  const aliasKey = aliasKeyFor(config, pageUrl, key);

  try {
    await runExclusiveForProject(`s3:${target.id}`, upload);
  } catch (err) {
    const reason = err.code === 'NOT_OURS' ? err.message : describeAwsError(err);
    console.error(`${LOG} upload failed — key=${key}: ${reason}`);
    return fail(`S3 upload failed: ${reason}`);
  }

  console.log(`${LOG} uploaded — s3://${config.bucket}/${key}${aliasKey ? ` (+ ${aliasKey})` : ''} url=${pageUrl}`);

  // Clear the CloudFront cache for this page (a new page may have a cached
  // 403/404; a re-published page has the old copy cached).
  let cacheNote = '';
  if (config.cloudfrontDistributionId) {
    const inv = await invalidate(cfClientFactory(config, token), config.cloudfrontDistributionId, invalidationPaths(pageUrl));
    cacheNote = inv.ok ? ` CloudFront cache cleared (${inv.id || 'requested'}).` : ` Warning: CloudFront cache could not be cleared (${inv.error}); the old copy may show for a few minutes.`;
    if (!inv.ok) console.warn(`${LOG} CloudFront invalidation failed — ${inv.error}`);
  }

  return {
    success: true,
    provider: 's3',
    deploymentId: null,
    url: pageUrl,
    filePath: `s3://${config.bucket}/${key}`,
    message: `Uploaded ${key} to S3 bucket ${config.bucket}. Public URL: ${pageUrl}.${cacheNote} Live status is confirmed separately by the live check.`,
  };
}

// Removes a page this adapter uploaded. Only ever deletes an object tagged as
// ours; a missing object counts as already removed.
export async function deleteFromS3Target({ target, entry, clientFactory = defaultS3ClientFactory, cfClientFactory = defaultCloudFrontClientFactory }) {
  const config = target.config || {};
  const problem = validateS3Config(config);
  if (problem) return { success: false, provider: 's3', message: problem };
  const token = decryptCredential(target.encrypted_credentials);
  const slug = slugifyForFile(entry?.keyword || 'page');
  const key = s3KeyFor({ prefix: normalizePrefix(config.prefix), slug, keyStyle: config.keyStyle });
  const pageUrl = resolveS3PublicUrl({ pageUrlTemplate: config.pageUrlTemplate, slug });
  const aliasKey = aliasKeyFor(config, pageUrl, key);
  const client = clientFactory(config, token);

  const removeOne = async (k) => {
    const owner = await objectOwner(client, config.bucket, k);
    if (owner === 'none') return 'gone';
    if (owner === 'theirs') return 'theirs';
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: k }));
    return 'deleted';
  };
  const remove = async () => {
    const outcome = await removeOne(key);
    if (aliasKey && outcome !== 'theirs') await removeOne(aliasKey);
    return outcome;
  };

  let outcome;
  try {
    outcome = await runExclusiveForProject(`s3:${target.id}`, remove);
  } catch (err) {
    return { success: false, provider: 's3', message: `S3 delete failed: ${describeAwsError(err)}` };
  }
  if (outcome === 'theirs') {
    return { success: false, provider: 's3', notControlled: true, message: `${key} was not created by QuickSEO, so it was left in place.` };
  }
  if (config.cloudfrontDistributionId && pageUrl) {
    await invalidate(cfClientFactory(config, token), config.cloudfrontDistributionId, invalidationPaths(pageUrl));
  }
  return { success: true, provider: 's3', filePath: `s3://${config.bucket}/${key}`, message: outcome === 'gone' ? `${key} was already removed.` : `Removed ${key} from ${config.bucket}.` };
}
