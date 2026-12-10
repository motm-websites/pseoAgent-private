import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTENT_TYPES, CONCRETE_TYPES, getContentType, pageContentType, contentTypeOptions, pageRulesBlock } from './contentTypes.js';
import { keywordContentType, validateBulkStartKeywords, researchKeywords } from './bulkKeywords.js';
import { planNotesForEntry, needsNotes } from './bulkEntryNotes.js';
import { planPage } from './pagePlanner.js';
import { writePageContent } from './contentWriter.js';
import { effectiveWordCountTarget, withStatsOn } from './publishEntry.js';
import { renderContentBodyHtml } from './staticPageRenderer.js';
import { pageComponents } from '../billing/creditRules.js';
import { resolveWordCountTarget, ABSOLUTE_MAX_WORDS } from './wordCountTarget.js';

const IDS = ['educational', 'aeo', 'geo', 'pillar', 'commercial', 'industry', 'location', 'comparison', 'glossary', 'mixed'];
const PAGE_TYPES = new Set(['guide', 'landing', 'blog', 'comparison', 'article']);

test('every type has all fields; Mixed is last; ranges stay within the app limit', () => {
  assert.deepEqual(CONTENT_TYPES.map((t) => t.id), IDS);
  for (const t of CONCRETE_TYPES) {
    for (const f of ['id', 'label', 'shortDescription', 'keywordRules', 'pageRules']) assert.ok(typeof t[f] === 'string' && t[f].trim(), `${t.id}.${f}`);
    assert.ok(Number.isInteger(t.wordRange.min) && t.wordRange.max > t.wordRange.min && t.wordRange.max <= ABSOLUTE_MAX_WORDS, `${t.id} wordRange`);
    assert.ok(PAGE_TYPES.has(t.pageType), `${t.id} pageType`);
    assert.deepEqual(resolveWordCountTarget(t.wordRange).min, t.wordRange.min, `${t.id} range is valid`);
  }
  const mixed = getContentType('mixed');
  assert.ok(mixed.label && mixed.shortDescription && mixed.keywordRules);
  assert.deepEqual(getContentType('pillar').wordRange, { min: 3000, max: 4000 });
  assert.deepEqual(contentTypeOptions()[0], { id: 'educational', label: 'Educational guides', shortDescription: getContentType('educational').shortDescription });
});

test('unknown or empty ids return null; mixed is not a page type; no type = no prompt block', () => {
  for (const id of [null, undefined, '', 'nope', 'MIXEDX']) assert.equal(getContentType(id), null);
  assert.equal(getContentType(' GEO ').id, 'geo');
  assert.equal(pageContentType('mixed'), null);
  assert.equal(pageRulesBlock(null), '');
  assert.equal(pageRulesBlock('mixed'), '');
  assert.match(pageRulesBlock('aeo'), /Direct answers \(AEO\)[\s\S]*40-60 word/);
});

test('keywords: the chosen type, the AI pick for Mixed, nothing without a type; start check keeps only known types', () => {
  assert.deepEqual(keywordContentType(null), {});
  assert.deepEqual(keywordContentType('geo', 'aeo'), { content_type: 'geo' });
  assert.deepEqual(keywordContentType('mixed', 'aeo'), { content_type: 'aeo' });
  assert.deepEqual(keywordContentType('mixed', 'mixed'), { content_type: 'mixed' }, 'a file under Mixed: picked at generation');
  assert.deepEqual(keywordContentType('mixed', undefined), { content_type: 'mixed' });
  const { items } = validateBulkStartKeywords([{ keyword: 'a b', content_type: 'glossary' }, { keyword: 'c d', content_type: 'bogus' }, { keyword: 'e f' }, 'g h']);
  assert.equal(items[0].content_type, 'glossary');
  assert.ok(!('content_type' in items[1]) && !('content_type' in items[2]) && !('content_type' in items[3]), 'unknown or none: saved as before');
});

function fakeResearch(keywords, prompts) {
  return async (params) => {
    prompts.push(params.instructions);
    return { output: [{ type: 'web_search_call', status: 'completed', action: { type: 'search' } }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ keywords }) }] }] };
  };
}

test('research: no type keeps the old prompt; a type adds its rules; Mixed labels each keyword', async () => {
  const prompts = [];
  const site = { companyName: 'Acme' };
  const r0 = await researchKeywords({ site, count: 1, responsesImpl: fakeResearch([{ keyword: 'steel pipe sizes' }], prompts) });
  assert.match(prompts[0], /Mix of intents/);
  assert.doesNotMatch(prompts[0], /content_type|Content type/);
  assert.ok(!('content_type' in r0.keywords[0]));

  const r1 = await researchKeywords({ site, count: 2, contentType: 'mixed', responsesImpl: fakeResearch([{ keyword: 'what is ms pipe', content_type: 'glossary' }, { keyword: 'ms pipe price list', content_type: 'mixed' }], prompts) });
  assert.match(prompts[1], /"content_type":"educational\|aeo\|geo/);
  assert.match(prompts[1], /- glossary: Glossary and definitions/);
  assert.deepEqual(r1.keywords.map((k) => k.content_type), ['glossary', 'mixed']);

  const r2 = await researchKeywords({ site, count: 40, contentType: 'pillar', responsesImpl: fakeResearch([{ keyword: 'steel pipes' }, { keyword: 'pipe fittings' }], prompts) });
  assert.equal(r2.keywords.length, 2, 'pillar: about 1 per 20 asked');
  assert.match(r2.warnings.join(' '), /2 instead of 40/);

  const r3 = await researchKeywords({ site, count: 3, contentType: 'location', responsesImpl: fakeResearch([], prompts) });
  assert.equal(r3.keywords.length, 0);
  assert.match(r3.warnings.join(' '), /No places your business serves/);
});

test('planning notes: a Mixed page gets its type picked in the same call; a typed page gets its page type', async () => {
  const project = { company_name: 'Acme' };
  let prompt = '';
  const answer = (extra) => async (args) => ((prompt = args.prompt), JSON.stringify({ topic: 't', page_type: 'blog', seo_notes: 's', geo_notes: 'g', aeo_notes: 'a', ...extra }));
  assert.equal(needsNotes({ seo_notes: 's', content_type: 'mixed' }), true);
  assert.equal(needsNotes({ seo_notes: 's', content_type: 'geo' }), false);

  const mixed = await planNotesForEntry({ project, entry: { keyword: 'what is ms pipe', content_type: 'mixed' }, generateTextImpl: answer({ content_type: 'glossary' }) });
  assert.match(prompt, /"content_type": "string — one of educational/);
  assert.equal(mixed.content_type, 'glossary');
  assert.equal(mixed.page_type, 'article');
  const bad = await planNotesForEntry({ project, entry: { keyword: 'k', content_type: 'mixed' }, generateTextImpl: answer({ content_type: 'mixed' }) });
  assert.ok(!('content_type' in bad), 'never saved as a picked "mixed"');

  const typed = await planNotesForEntry({ project, entry: { keyword: 'ms pipe supplier', content_type: 'commercial' }, generateTextImpl: answer({}) });
  assert.match(prompt, /Content type: Service and product pages/);
  assert.equal(typed.page_type, 'landing');
  assert.ok(!('content_type' in typed));

  await planNotesForEntry({ project, entry: { keyword: 'k' }, generateTextImpl: answer({}) });
  assert.doesNotMatch(prompt, /Content type|content_type/, 'no type: prompt as before');
});

const BLUEPRINT_JSON = JSON.stringify({ metaTitle: 'T', metaDescription: 'D', primaryKeyword: 'k', outline: [{ heading: 'A', level: 'h2', keyPoints: [] }], faq: [], cta: { headline: 'h', body: 'b' } });

test('planner and writer: the type rules are in the planner prompt and in the shared prefix of EVERY writing call; none without a type', async () => {
  const run = async (contentType) => {
    const prompts = [];
    const impl = async (args) => (prompts.push(args.prompt), args.stage === 'page-planning' ? BLUEPRINT_JSON : '<p>Body.</p>');
    const blueprint = await planPage({ entry: { keyword: 'what is ms pipe', content_type: contentType }, companyData: '', siteProfile: {}, aiConfig: { provider: 'openai', model: 'gpt-5.6-terra', generateTextImpl: impl } });
    blueprint.faq = [{ question: 'Q?', answerGuidance: 'g' }];
    await writePageContent({ blueprint, companyData: '', siteProfile: {}, aiConfig: { provider: 'openai', model: 'gpt-5.6-terra', generateTextImpl: impl } });
    return { blueprint, prompts };
  };
  const typed = await run('glossary');
  assert.equal(typed.blueprint.contentType, 'glossary');
  assert.ok(typed.prompts.length >= 3, 'planner + section + FAQ (+ conclusion)');
  for (const p of typed.prompts) assert.match(p, /Content type: Glossary and definitions/);
  // In the shared prefix: before the per-call task, so OpenAI can cache it.
  for (const p of typed.prompts.slice(1)) assert.ok(p.indexOf('Content type:') < p.indexOf('TASK FOR THIS CALL'));

  const none = await run(null);
  assert.equal(none.blueprint.contentType, undefined);
  for (const p of none.prompts) assert.doesNotMatch(p, /Content type:/);
  // Same prompts apart from the type block.
  assert.equal(typed.prompts[1].replace(/\nContent type: [^\n]*\n[^\n]*\n/, ''), none.prompts[1]);
});

test('word count: Content Preferences wins, then the type range, then the default', () => {
  const prefs = { content_preferences: { wordCountTarget: { min: 800, max: 1000 } } };
  assert.deepEqual(effectiveWordCountTarget({ content_type: 'pillar' }, prefs), { min: 800, max: 1000 });
  assert.deepEqual(effectiveWordCountTarget({ content_type: 'pillar' }, {}), { min: 3000, max: 4000 });
  assert.equal(effectiveWordCountTarget({ content_type: 'mixed' }, {}), null);
  assert.equal(effectiveWordCountTarget({}, {}), null);
});

test('GEO: stats requested (and so charged) even with the project option off', () => {
  const prev = process.env.PSEO_STATS_ENABLED;
  process.env.PSEO_STATS_ENABLED = 'true';
  try {
    const project = { ai_provider: 'openai', content_preferences: { toc: { placement: 'left' } } };
    assert.equal(pageComponents(project).stats, false);
    const geo = withStatsOn(project);
    assert.equal(pageComponents(geo).stats, true);
    assert.equal(pageComponents(geo).toc, true, 'other preferences kept');
    assert.equal(pageComponents(withStatsOn({ ai_provider: 'openai', content_preferences: null })).stats, true);
  } finally {
    if (prev === undefined) delete process.env.PSEO_STATS_ENABLED;
    else process.env.PSEO_STATS_ENABLED = prev;
  }
});

test('WordPress body: FAQPage schema for AEO and glossary only', () => {
  const base = { sections: [{ heading: 'A', level: 'h2', bodyHtml: '<p>x</p>' }], faq: [{ question: 'What is X?', answerHtml: '<p>X is y.</p>' }] };
  assert.match(renderContentBodyHtml({ ...base, contentType: 'aeo' }), /"@type":"FAQPage"/);
  assert.match(renderContentBodyHtml({ ...base, contentType: 'glossary' }), /"@type":"FAQPage"/);
  assert.doesNotMatch(renderContentBodyHtml({ ...base, contentType: 'geo' }), /FAQPage/);
  assert.equal(renderContentBodyHtml({ ...base }), renderContentBodyHtml({ ...base, contentType: 'commercial' }), 'other pages unchanged');
});
