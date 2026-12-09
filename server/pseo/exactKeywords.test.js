import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { cleanKeyword, linesToCandidates, dedupeKeywords } from './bulkKeywords.js';
import { typedKeywordEntries, parseTypedKeywords, withFlags, MAX_TYPED_KEYWORDS } from './typedKeywords.js';
import { exactKeywordOf, displayExactKeyword, fixExactMetaTitle, applyExactKeyword } from './exactKeyword.js';
import { slugifyForFile, pageH1, toTitleCase, renderStaticHtmlPage } from './staticPageRenderer.js';
import { planPage } from './pagePlanner.js';
import { fixExactTitle, autoFixContent } from './contentAutoFix.js';
import { validatePage } from './seoValidation.js';
import { generateNextjsPage, detectNextjsLayout } from './nextjsComponentGenerator.js';
import { renderPageTsx } from './renderPage.js';
import { deployToWordpressTarget } from './publishers/wordpressAdapter.js';
import { encryptCredential } from '../lib/credentialsCrypto.js';

process.env.CREDENTIALS_ENCRYPTION_KEY ||= crypto.randomBytes(32).toString('hex');

// ---- 1. Input: list markers only, never the keyword itself ----

test('cleanKeyword strips only real list markers and wrapping quotes; "3-phase", "12-volt", "2024:" are kept', () => {
  const cases = {
    '3-phase motor': '3-phase motor',
    '12-volt battery charger': '12-volt battery charger',
    '2024: seo trends': '2024: seo trends',
    '5) things': 'things',
    '1. best pumps': 'best pumps',
    '1) best pumps': 'best pumps',
    '- jute bags': 'jute bags',
    '* jute bags': 'jute bags',
    '• jute bags': 'jute bags',
    '"best pumps"': 'best pumps',
    '5" pipe fittings': '5" pipe fittings',
    '24/7 plumber pune': '24/7 plumber pune',
    '-5 degree freezer': '-5 degree freezer',
    '  iPhone   repair ': 'iPhone repair',
  };
  for (const [raw, want] of Object.entries(cases)) assert.equal(cleanKeyword(raw), want, raw);
});

test('.txt / .docx lines are never split on commas or semicolons: "plumber, pune" is one keyword', () => {
  assert.deepEqual(linesToCandidates('plumber, pune\nlead gen; b2b\n\n').map((c) => c.keyword), ['plumber, pune', 'lead gen; b2b']);
});

// ---- 2. Create new pages / Setup: typed keywords exactly as written ----

test('typed keywords: split on new lines, commas and semicolons, trimmed only (no other cleaning), stored as keyword AND exact_keyword', () => {
  const r = typedKeywordEntries('  iPhone repair near me \n\n3-phase motor price\nplumber, pune\n- jute bags\nB2B lead generation for SaaS', []);
  assert.deepEqual(r.entries.map((e) => [e.keyword, e.exact_keyword]), [
    ['iPhone repair near me', 'iPhone repair near me'],
    ['3-phase motor price', '3-phase motor price'],
    ['plumber', 'plumber'],
    ['pune', 'pune'],
    ['- jute bags', '- jute bags'],
    ['B2B lead generation for SaaS', 'B2B lead generation for SaaS'],
  ]);
  assert.deepEqual(parseTypedKeywords(' a \r\n\r\n b '), ['a', 'b']);
});

test('typed keywords: exact duplicates and same-address keywords are dropped; near-duplicates are flagged, not removed', () => {
  const r = typedKeywordEntries('plumber in pune\nPlumber in Pune\nbest plumber pune\nplumber-in-pune\nleak repair costs', ['Leak Repair Cost']);
  assert.deepEqual(r.entries.map((e) => e.keyword), ['plumber in pune', 'best plumber pune', 'leak repair costs']);
  assert.deepEqual(r.entries.map((e) => e.flag?.reason || null), [null, 'near-duplicate', 'similar-in-project']);
  assert.deepEqual(r.removed.map((x) => x.reason), ['duplicate', 'same-url']);
  const rows = withFlags([{ id: 1, keyword: 'plumber in pune' }, { id: 2, keyword: 'best plumber pune' }], r.entries);
  assert.equal(rows[0].flag, undefined);
  assert.equal(rows[1].flag.similarTo, 'plumber in pune');
});

test('typed keywords: limits and empty input', () => {
  assert.match(typedKeywordEntries('  \n ', []).error, /at least one/);
  assert.match(typedKeywordEntries('a\nb', ['A', 'b']).error, /already in this project/);
  const many = Array.from({ length: MAX_TYPED_KEYWORDS + 1 }, (_, i) => `keyword number ${i}`).join('\n');
  assert.match(typedKeywordEntries(many, []).error, /At most 20/);
});

test('Automated pages: a keyword only near another one is kept (flagged); only exact/same-address duplicates go', () => {
  const { kept, removed } = dedupeKeywords([{ keyword: '3-phase motor' }, { keyword: 'three phase motor' }, { keyword: '3 phase motor' }], []);
  assert.deepEqual(kept.map((k) => k.keyword), ['3-phase motor', 'three phase motor']);
  assert.deepEqual(removed.map((r) => [r.keyword, r.reason]), [['3 phase motor', 'same-url']]);
});

// ---- 3. Generation: H1, title, primary/focus keyword, slug ----

test('H1 / post title: exact text (SaaS, iPhone, pSEO kept); only an all-lowercase keyword gets a capital first letter', () => {
  const h1 = (exact) => pageH1({ keyword: exact, exact_keyword: exact });
  assert.equal(h1('B2B lead generation for SaaS'), 'B2B lead generation for SaaS');
  assert.equal(h1('iPhone repair near me'), 'iPhone repair near me');
  assert.equal(h1('what is pSEO'), 'what is pSEO');
  assert.equal(h1('lead generation for steel suppliers'), 'Lead generation for steel suppliers');
  assert.equal(h1('3-phase motor price'), '3-phase motor price');
  assert.equal(h1('CNC machining vs 3D printing'), 'CNC machining vs 3D printing');
  assert.equal(h1('बी2बी लीड जनरेशन'), 'बी2बी लीड जनरेशन');
  // AI-discovered keyword (no exact_keyword): title-cased as before.
  assert.equal(pageH1({ keyword: 'iPhone repair near me' }), toTitleCase('iPhone repair near me'));
  assert.equal(exactKeywordOf({ exact_keyword: '   ' }), null);
});

test('meta title starts with the exact keyword: a question rewrite is replaced, a short suffix is kept, a long suffix is shortened, the keyword is never cut', () => {
  const exact = 'Best Cleaning Chemicals for Conveyor Belts';
  assert.equal(fixExactMetaTitle({ title: 'What Are the Best Cleaning Chemicals for Conveyor Belts?', exact }), exact);
  assert.equal(fixExactMetaTitle({ title: `${exact}: A Guide`, exact }), `${exact}: A Guide`);
  assert.equal(fixExactMetaTitle({ title: `${exact.toLowerCase()} | Brykon`, exact }), `${exact} | Brykon`, 'keyword spelled as typed');
  const long = fixExactMetaTitle({ title: `${exact}: The Complete Buyer Guide for Food Plants in India`, exact });
  assert.ok(long.startsWith(exact) && long.length <= 60, long);
  const huge = 'industrial conveyor belt cleaning chemicals for dairy and food processing plants in india';
  assert.equal(fixExactMetaTitle({ title: 'x', exact: huge }), displayExactKeyword(huge), 'a keyword longer than the limit is kept whole');
  assert.equal(displayExactKeyword('steel pipes'), 'Steel pipes');
});

test('applyExactKeyword forces primaryKeyword (Rank Math focus keyword) and the title start; no exact keyword -> blueprint unchanged', () => {
  const bp = { primaryKeyword: 'best conveyor belt cleaners', metaTitle: 'How Do You Clean Conveyor Belts?' };
  const out = applyExactKeyword(bp, { exact_keyword: 'conveyor belt cleaning chemicals' });
  assert.equal(out.primaryKeyword, 'conveyor belt cleaning chemicals');
  assert.equal(out.metaTitle, 'Conveyor belt cleaning chemicals');
  assert.equal(applyExactKeyword(bp, { keyword: 'x' }), bp);
});

test('planPage: the prompt carries the EXACT KEYWORD rules, no longer claims metaTitle is the H1, and the AI cannot change the keyword', async () => {
  let prompt = '';
  const json = JSON.stringify({ pageType: 'blog', metaTitle: 'What Are iPhone Repair Options Near Me?', metaDescription: 'd', primaryKeyword: 'iphone repair', secondaryKeywords: [], outline: [], faq: [], internalLinks: [], externalCitations: [], cta: {} });
  const aiConfig = { generateTextImpl: async (a) => ((prompt = a.prompt), json) };
  const bp = await planPage({ entry: { keyword: 'iPhone repair near me', exact_keyword: 'iPhone repair near me' }, companyData: '', siteProfile: {}, competitorInsights: null, aiConfig });
  assert.equal(bp.primaryKeyword, 'iPhone repair near me');
  assert.equal(bp.metaTitle, 'iPhone repair near me');
  assert.match(prompt, /EXACT KEYWORD \(set by the user, never change it\): "iPhone repair near me"/);
  assert.match(prompt, /It is NOT the visible H1/);
  assert.doesNotMatch(prompt, /rendered directly as the page's one and only visible H1|the H1 is metaTitle itself|it is the H1, not a separate/);
  // AI-discovered keyword: no exact block, AI's output kept.
  const ai = await planPage({ entry: { keyword: 'iphone repair' }, companyData: '', siteProfile: {}, competitorInsights: null, aiConfig });
  assert.equal(ai.metaTitle, 'What Are iPhone Repair Options Near Me?');
  assert.doesNotMatch(prompt, /EXACT KEYWORD/);
});

test('auto-fix of a failing title keeps the exact keyword and only shortens its suffix', () => {
  const exact = 'lead generation for steel suppliers';
  assert.equal(fixExactTitle({ title: `${exact}: how manufacturers and distributors find steady buyers every month`, exact, companyName: 'MOTM' }).startsWith('Lead generation for steel suppliers'), true);
  const content = { meta: { title: 'How Do Steel Suppliers Generate Leads in a Competitive Market Today?' } };
  const { content: fixed } = autoFixContent({ content, validation: { seo: { issues: ['meta title length is 70 characters'] } }, blueprint: { primaryKeyword: exact }, entry: { keyword: exact, exact_keyword: exact }, companyName: 'MOTM' });
  assert.equal(fixed.meta.title, 'Lead generation for steel suppliers');
});

test('validation: no keyword-drift penalty for an exact keyword', () => {
  const content = { meta: { title: 'Steel pipes', description: 'Steel pipes for builders.', primaryKeyword: 'steel pipes' }, sections: [{ heading: 'Steel pipes', level: 'h2', bodyHtml: '<p>Steel pipes.</p>' }], faq: [] };
  const drift = (entry) => validatePage({ content, blueprint: { primaryKeyword: 'galvanised tubing suppliers' }, siteProfile: {}, entry }).seo.issues.some((i) => /differs substantially/.test(i));
  assert.equal(drift({ keyword: 'steel pipes' }), true);
  assert.equal(drift({ keyword: 'steel pipes', exact_keyword: 'steel pipes' }), false);
});

test('slug: slugifyForFile(exact); Latin text gives exactly the old slug, non-Latin text a readable one instead of "page"', () => {
  const oldSlug = (s) => String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'page';
  for (const k of ['B2B lead generation for SaaS', '3-phase motor price', 'plumber, pune', 'café crème brûlée', 'Jardín & Co. 2024', '  --x--  ', '']) assert.equal(slugifyForFile(k), oldSlug(k), k);
  assert.equal(slugifyForFile('बी2बी लीड जनरेशन'), 'बी2बी-लीड-जनरेशन');
  assert.equal(slugifyForFile('लीड जनरेशन in Pune'), 'लीड-जनरेशन-in-pune');
  assert.equal(slugifyForFile('Сантехник Москва'), 'сантехник-москва');
  assert.equal(slugifyForFile('../etc/passwd'), 'etc-passwd', 'still path-safe');
});

// ---- 4. Renderers / publishers ----

const CONTENT = { meta: { title: 'iPhone repair near me | Fixit', description: 'd', primaryKeyword: 'iPhone repair near me' }, sections: [{ heading: 'Why repair an iPhone', level: 'h2', bodyHtml: '<p>x</p>' }], faq: [] };
const ENTRY = { id: 'e1', keyword: 'iPhone repair near me', exact_keyword: 'iPhone repair near me' };

test('static HTML: the H1 is the exact keyword and the <title> starts with it', () => {
  const { html } = renderStaticHtmlPage({ content: CONTENT, entry: ENTRY, companyName: 'Fixit' });
  assert.match(html, /<h1>iPhone repair near me<\/h1>/);
  assert.match(html, /<title>iPhone repair near me \| Fixit<\/title>/);
});

test('React page: the H1 is the exact keyword', () => {
  const { tsxSource } = renderPageTsx({ content: CONTENT, blueprint: {}, siteProfile: { appDir: 'client', existingPages: [] }, entry: ENTRY, slug: 'iphone-repair-near-me', companyName: 'Fixit' });
  assert.match(tsxSource, /<h1>\{"iPhone repair near me"\}<\/h1>/);
});

test('Next.js page: the H1 is the exact keyword', () => {
  const layout = detectNextjsLayout(['next.config.js', 'app/layout.tsx', 'app/page.tsx']);
  const { code } = generateNextjsPage({ layout, slug: slugifyForFile(ENTRY.exact_keyword), content: CONTENT, entry: ENTRY, companyName: 'Fixit' });
  assert.match(code, /<h1>\{"iPhone repair near me"\}<\/h1>/);
});

test('WordPress: post title = exact keyword (no title-casing), slug from it, Rank Math focus keyword = exact', async () => {
  const LINK = 'https://wp.example/iphone-repair-near-me/';
  const sent = { post: null, rankMath: null };
  const page = '<h1>iPhone repair near me</h1><h2>Why repair an iPhone</h2><title>iPhone repair near me | Fixit</title>';
  const fetchImpl = async (url, opts = {}) => {
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (url.includes('/posts?per_page=5')) return json(200, []);
    if (url.includes('/categories')) return json(200, [{ id: 3 }]);
    if (url.includes('/posts?slug=')) return json(200, []);
    if (url.endsWith('/rankmath/v1/updateMeta')) return (sent.rankMath = JSON.parse(opts.body)), json(200, {});
    if (opts.method === 'POST') return (sent.post ||= JSON.parse(opts.body)), json(201, { id: 9, link: LINK });
    if (url.startsWith(LINK)) return { ok: true, status: 200, text: async () => page };
    throw new Error(`unexpected ${url}`);
  };
  const target = { id: 't', method: 'wordpress', config: { siteUrl: 'https://wp.example', username: 'u' }, encrypted_credentials: encryptCredential('p') };
  const r = await deployToWordpressTarget({ target, entry: ENTRY, content: CONTENT, fetchImpl, sleep: async () => {} });
  assert.equal(r.success, true, r.message);
  assert.equal(sent.post.title, 'iPhone repair near me');
  assert.equal(sent.post.slug, 'iphone-repair-near-me');
  assert.equal(sent.rankMath.meta.rank_math_focus_keyword, 'iPhone repair near me');
  assert.equal(sent.rankMath.meta.rank_math_title, 'iPhone repair near me | Fixit');
});
