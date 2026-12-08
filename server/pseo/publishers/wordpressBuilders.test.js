import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { deployToWordpressTarget, verifyLiveContent, detectPageBuilder, findPageBuilder, builderMessage, PAGE_BUILDERS } from './wordpressAdapter.js';
import { notShownFields } from '../publishEntry.js';
import { encryptCredential } from '../../lib/credentialsCrypto.js';

process.env.CREDENTIALS_ENCRYPTION_KEY ||= crypto.randomBytes(32).toString('hex');

const LINK = 'https://site.example/lead-generation-for-steel-suppliers/';
const HEADING = 'Why Steel Suppliers Struggle to Find Buyers';
// One section -> its H2 is the first one in the body.
const CONTENT = { sections: [{ heading: HEADING, level: 'h2', bodyHtml: '<p>new</p>' }] };
const NEW_PAGE = `<h1>Lead Generation For Steel Suppliers</h1><h2>${HEADING}</h2><p>new</p>`;
const OLD_PAGE = '<h1>Lead Generation For Steel Suppliers</h1><h2>Old Section</h2>';
const OLD_ELEMENTOR_PAGE = `<div data-elementor-type="wp-post" data-elementor-id="55" class="elementor elementor-55">${OLD_PAGE}</div>`;

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const html = (body) => ({ ok: true, status: 200, text: async () => body });

// Fake WordPress site. `existing`: the slug lookup's post (or none); `livePages`:
// what the post's public URL returns on each read (the last one repeats).
function fakeWordpress({ existing = null, livePages = [NEW_PAGE] } = {}) {
  const calls = { updates: [], liveReads: [], rankMath: [] };
  const fetchImpl = async (url, opts = {}) => {
    if (url.includes('/posts?per_page=5')) return json(200, []); // theme title check: can't tell
    if (url.includes('/categories')) return json(200, [{ id: 3 }]);
    if (url.includes('/posts?slug=')) return json(200, existing ? [existing] : []);
    if (url.endsWith('/rankmath/v1/updateMeta')) {
      calls.rankMath.push(JSON.parse(opts.body));
      return json(200, {});
    }
    if (opts.method === 'POST') {
      calls.updates.push(url);
      return json(200, { id: 55, link: LINK });
    }
    if (url.startsWith(LINK)) {
      calls.liveReads.push(url);
      return html(livePages[Math.min(calls.liveReads.length - 1, livePages.length - 1)]);
    }
    throw new Error(`unexpected ${url}`);
  };
  return { fetchImpl, calls };
}
const target = () => ({ id: 't-wp', method: 'wordpress', config: { siteUrl: 'https://site.example', username: 'admin' }, encrypted_credentials: encryptCredential('app-password') });
const publish = (site, content = CONTENT) =>
  deployToWordpressTarget({ target: target(), entry: { keyword: 'lead generation for steel suppliers' }, content, fetchImpl: site.fetchImpl, sleep: async () => {} });

test('every listed builder is detected from its own signal, and named in the message', () => {
  const cases = [
    ['Elementor', { meta: { _elementor_edit_mode: 'builder' } }],
    ['Elementor', { html: '<div data-elementor-id="55">', postId: 55 }],
    ['Divi', { meta: { _et_pb_use_builder: 'on' } }],
    ['Divi', { raw: '[et_pb_section fb_built="1"][/et_pb_section]' }],
    ['Divi', { html: '<body class="single et_pb_pagebuilder_layout">', postId: 55 }],
    ['WPBakery', { meta: { _wpb_vc_js_status: 'true' } }],
    ['WPBakery', { raw: '[vc_row][vc_column]x[/vc_column][/vc_row]' }],
    ['Beaver Builder', { meta: { _fl_builder_enabled: '1' } }],
    ['Beaver Builder', { html: '<div class="fl-builder-content fl-builder-content-55" data-post-id="55">', postId: 55 }],
    ['Oxygen', { meta: { ct_builder_shortcodes: '[ct_section]' } }],
    ['Bricks', { meta: { _bricks_editor_mode: 'bricks' } }],
  ];
  for (const [name, input] of cases) assert.equal(detectPageBuilder(input), name, JSON.stringify(input));
  assert.deepEqual([...new Set(cases.map(([n]) => n))], PAGE_BUILDERS.map((b) => b.name), 'every builder in the list has a case');
  assert.equal(builderMessage('Divi'), 'Edited in Divi - switch it back to the WordPress editor, then re-publish');
});

test('not a builder: switched-off meta, a builder header/footer of another id, Divi theme modules on a normal post, plain content', () => {
  assert.equal(detectPageBuilder({ meta: { _elementor_edit_mode: '', _et_pb_use_builder: 'off', _fl_builder_enabled: '0', _bricks_page_content_2: [] } }), null);
  assert.equal(detectPageBuilder({ html: '<div data-elementor-id="9001" class="elementor-location-header">', postId: 55 }), null);
  assert.equal(detectPageBuilder({ html: '<body class="single"><div class="et_pb_section et_pb_section_0_tb_header">', postId: 55 }), null);
  assert.equal(detectPageBuilder({ html: '<div class="fl-builder-content fl-builder-content-9001">', postId: 55 }), null);
  assert.equal(detectPageBuilder({ raw: '<h2>Plain</h2><p>WordPress editor</p>', html: NEW_PAGE, postId: 55 }), null);
});

test('findPageBuilder: meta/saved content first (no page read); else the live page; unreadable -> null', async () => {
  let reads = 0;
  const page = (body) => async () => (reads++, html(body));
  assert.equal(await findPageBuilder({ id: 55, link: LINK, content: { raw: '[vc_row]' } }, page('')), 'WPBakery');
  assert.equal(reads, 0);
  assert.equal(await findPageBuilder({ id: 55, link: LINK, meta: {} }, page(OLD_ELEMENTOR_PAGE)), 'Elementor');
  assert.equal(await findPageBuilder({ id: 55, link: LINK }, async () => { throw new Error('down'); }), null);
  assert.equal(await findPageBuilder({ id: 55 }, page(OLD_ELEMENTOR_PAGE)), null, 'no link: nothing to read');
});

test('a builder-built post is never updated: verificationFailed with the builder named', async () => {
  const site = fakeWordpress({ existing: { id: 55, link: LINK, content: { raw: '[et_pb_section][/et_pb_section]' } } });
  const r = await publish(site);
  assert.equal(r.success, false);
  assert.equal(r.verificationFailed, true);
  assert.equal(r.message, 'Edited in Divi - switch it back to the WordPress editor, then re-publish (WordPress post 55).');
  assert.deepEqual(site.calls.updates, [], 'the post was left untouched');
});

test('meta not exposed: the live page\'s Elementor wrapper for this post id is enough', async () => {
  const site = fakeWordpress({ existing: { id: 55, link: LINK, meta: {} }, livePages: [OLD_ELEMENTOR_PAGE] });
  const r = await publish(site);
  assert.equal(r.verificationFailed, true);
  assert.match(r.message, /^Edited in Elementor - /);
  assert.deepEqual(site.calls.updates, []);
});

test('update accepted but the live page still shows the old sections -> verificationFailed after retries, with the reason', async () => {
  const site = fakeWordpress({ existing: { id: 55 }, livePages: [OLD_PAGE] });
  const r = await publish(site);
  assert.equal(r.success, false);
  assert.equal(r.verificationFailed, true);
  assert.match(r.message, /^Updated the existing WordPress post\. But the live page does not show the first section "why steel suppliers struggle to find buyers"/);
  assert.match(r.message, /page cache or page builder/);
  assert.equal(site.calls.liveReads.length, 4, 'addH1IfMissing read + 3 content checks');
});

test('Rank Math fields are saved BEFORE the content check, so a failed check never loses them', async () => {
  const site = fakeWordpress({ existing: { id: 55 }, livePages: [OLD_PAGE] });
  const r = await publish(site, { ...CONTENT, meta: { title: 'Steel Leads | Site', description: 'How steel suppliers find buyers.' } });
  assert.equal(r.verificationFailed, true);
  assert.equal(site.calls.rankMath.length, 1);
  assert.equal(r.seoMeta.status, 'saved');
  assert.match(r.message, /Rank Math SEO metadata saved/);
});

test('a page cache that catches up on the 2nd read -> success; every check read carries a cache-busting query', async () => {
  const site = fakeWordpress({ existing: { id: 55 }, livePages: [NEW_PAGE, OLD_PAGE, NEW_PAGE] });
  const r = await publish(site);
  assert.equal(r.success, true);
  assert.equal(r.verificationFailed, undefined);
  assert.ok(site.calls.liveReads.slice(1).every((u) => /[?&]pseo_check=\d+/.test(u)));
});

test('verifyLiveContent: theme-independent; first H2 + visible title H1; WordPress curly quotes/dashes match; unreadable -> null', async () => {
  const args = { url: LINK, postId: 55, bodyHtml: "<h2>Don't Wait -- Act &amp; Grow</h2>", title: "Lead Generation: Don't Wait", sleep: async () => {}, attempts: 1 };
  // Any theme markup, texturized by WordPress.
  const texturized = '<header><div class="x-title"><h1 itemprop="headline">Lead Generation: Don&#8217;t Wait</h1></div></header><article><h2>Don’t Wait &#8212; Act &amp; Grow</h2></article>';
  assert.equal((await verifyLiveContent({ ...args, bodyHtml: "<h2>Don't Wait — Act &amp; Grow</h2>", fetchImpl: async () => html(texturized) })).ok, true);
  const noH1 = await verifyLiveContent({ ...args, fetchImpl: async () => html("<!-- <h1>Lead Generation: Don't Wait</h1> --><h2>Don't Wait -- Act &amp; Grow</h2>") });
  assert.equal(noH1.ok, false);
  assert.match(noH1.detail, /an H1 with the title/);
  assert.equal((await verifyLiveContent({ ...args, fetchImpl: async () => html(OLD_ELEMENTOR_PAGE) })).builder, 'Elementor');
  assert.equal((await verifyLiveContent({ ...args, fetchImpl: async () => ({ ok: false, status: 503 }) })).ok, null);
  assert.equal((await verifyLiveContent({ ...args, fetchImpl: async () => { throw new Error('down'); } })).ok, null);
});

test('publishEntry: a page the site does not show is verification_failed (a run continues) with NO re-check URL', () => {
  assert.deepEqual(notShownFields({ message: 'Edited in Divi - …' }), { generation_status: 'verification_failed', generation_error: 'Edited in Divi - …', expected_url: null });
});
