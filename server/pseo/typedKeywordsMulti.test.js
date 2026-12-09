import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { splitTypedKeywords } from './keywordSplit.js';
import { splitTypedKeywords as frontendSplit } from '../../src/lib/keywordSplit.js';
import { parseTypedKeywords, typedKeywordEntries, planBatchKeywords, withFlags, isRewordingOf, MAX_TYPED_KEYWORDS } from './typedKeywords.js';
import { linesToCandidates } from './bulkKeywords.js';

// The real case from the pm2 log: typed, comma-separated.
const TEN = [
  'How to Use Trigger Events to Make B2B Outreach More Relevant',
  'B2B lead generation for SaaS',
  'iPhone repair near me',
  '3-phase motor price',
  'export documentation checklist',
  'industrial trade fairs in Australia',
  'India market entry for German companies',
  'answer engine optimization for B2B',
  '90 day B2B growth plan',
  'CNC machining vs 3D printing',
];
const SEPARATORS = {
  newlines: (k) => k.join('\n'),
  'windows newlines': (k) => k.join('\r\n'),
  commas: (k) => k.join(', '),
  semicolons: (k) => k.join(';'),
  mixed: (k) => k.map((x, i) => (i === 0 ? x : `${['\n', ', ', ' ; ', '\n\n'][i % 4]}${x}`)).join(''),
  'blank lines + extra spaces': (k) => `\n\n  ${k.join('  ,\n\n   ')}   \n , ;\n`,
};

test('split: 1, 3 and 10 keywords, by new lines, commas, semicolons and mixed, with blank lines and extra spaces', () => {
  for (const n of [1, 3, 10]) {
    const want = TEN.slice(0, n);
    for (const [name, join] of Object.entries(SEPARATORS)) assert.deepEqual(splitTypedKeywords(join(want)), want, `${n} keyword(s), ${name}`);
  }
  assert.deepEqual(splitTypedKeywords(''), []);
  assert.deepEqual(splitTypedKeywords(' ,\n ; '), []);
});

test('the frontend counter uses the same rule: the two keywordSplit.js copies are identical and agree', () => {
  const server = readFileSync(new URL('./keywordSplit.js', import.meta.url), 'utf8');
  const frontend = readFileSync(new URL('../../src/lib/keywordSplit.js', import.meta.url), 'utf8');
  assert.equal(frontend.replace(/\r\n/g, '\n'), server.replace(/\r\n/g, '\n'), 'src/lib/keywordSplit.js must stay byte-identical to server/pseo/keywordSplit.js');
  for (const [, join] of Object.entries(SEPARATORS)) assert.deepEqual(frontendSplit(join(TEN)), splitTypedKeywords(join(TEN)));
  assert.equal(parseTypedKeywords(SEPARATORS.mixed(TEN)).length, frontendSplit(SEPARATORS.mixed(TEN)).length);
});

test('each typed keyword is saved exactly as typed, as keyword AND exact_keyword (1, 3, 10; commas and new lines)', () => {
  for (const n of [1, 3, 10]) {
    for (const join of [SEPARATORS.commas, SEPARATORS.newlines, SEPARATORS['blank lines + extra spaces']]) {
      const { entries } = typedKeywordEntries(join(TEN.slice(0, n)), []);
      assert.deepEqual(entries.map((e) => e.keyword), TEN.slice(0, n));
      assert.ok(entries.every((e) => e.exact_keyword === e.keyword));
    }
  }
});

test('.txt / .docx keyword files are still one keyword per line: commas are not split there', () => {
  assert.deepEqual(linesToCandidates('plumber, pune\nlead gen; b2b').map((c) => c.keyword), ['plumber, pune', 'lead gen; b2b']);
});

test('flags still match their keywords after splitting', () => {
  const r = typedKeywordEntries('plumber in pune, best plumber pune; leak repair cost', []);
  const rows = withFlags(r.entries.map((e, i) => ({ id: i, keyword: e.keyword })), r.entries);
  assert.deepEqual(rows.map((x) => [x.keyword, x.flag?.reason || null]), [['plumber in pune', null], ['best plumber pune', 'near-duplicate'], ['leak repair cost', null]]);
  assert.equal(rows[1].flag.similarTo, 'plumber in pune');
});

// ---- planBatchKeywords: typed always kept; the AI only adds ----

const ai = (keywords) => {
  const calls = [];
  return { calls, aiPlan: async (seed, count) => (calls.push({ seed, count }), keywords.map((keyword) => ({ keyword, topic: 't', page_type: 'guide', seo_notes: 'n' }))) };
};

test('not ticked: typed keywords only, the AI is never called', async () => {
  const { calls, aiPlan } = ai(['anything']);
  const r = await planBatchKeywords({ text: TEN.slice(0, 3).join(', '), aiSuggest: false, aiPlan });
  assert.equal(r.path, 'typed');
  assert.equal(r.typedCount, 3);
  assert.deepEqual(r.entries.map((e) => [e.keyword, e.exact_keyword]), TEN.slice(0, 3).map((k) => [k, k]));
  assert.equal(calls.length, 0);
});

test('ticked: every typed keyword is kept exactly and first; the AI only adds new ones (its rewordings of typed keywords are dropped)', async () => {
  const typed = TEN.slice(0, 3).join(', ');
  const { calls, aiPlan } = ai([
    'how to use trigger events for B2B outreach', // rewording of typed #1 (the real pm2 case)
    'b2b lead generation for saas', // same as typed #2, other case
    'B2B lead-generation for SaaS', // same page address as typed #2
    'cold email deliverability checklist', // new
    'LinkedIn outreach for manufacturers', // new
  ]);
  const r = await planBatchKeywords({ text: typed, aiSuggest: true, aiPlan, aiCount: 5 });
  assert.equal(r.path, 'typed+ai');
  assert.deepEqual(r.entries.slice(0, 3).map((e) => [e.keyword, e.exact_keyword]), TEN.slice(0, 3).map((k) => [k, k]), 'typed keywords unchanged, first');
  assert.deepEqual(r.entries.slice(3).map((e) => [e.keyword, e.exact_keyword]), [['cold email deliverability checklist', null], ['LinkedIn outreach for manufacturers', null]]);
  assert.equal(r.entries[3].seo_notes, 'n', 'AI planning notes kept');
  assert.equal(r.aiAdded, 2);
  assert.deepEqual(calls, [{ seed: TEN.slice(0, 3), count: 5 }], 'the AI gets the typed keywords as its seed');
});

test('ticked with 10 typed keywords: the AI fills only up to the batch limit', async () => {
  const { calls, aiPlan } = ai(Array.from({ length: 20 }, (_, i) => `new keyword idea ${i}`));
  const r = await planBatchKeywords({ text: TEN.join('\n'), aiSuggest: true, aiPlan, aiCount: 20 });
  assert.equal(r.entries.length, MAX_TYPED_KEYWORDS);
  assert.deepEqual(r.entries.slice(0, 10).map((e) => e.keyword), TEN);
  assert.equal(calls[0].count, 10);
});

test('ticked: if the AI fails, the typed keywords are still saved', async () => {
  const r = await planBatchKeywords({ text: 'a keyword, b keyword', aiSuggest: true, aiPlan: async () => { throw new Error('OpenAI 429'); } });
  assert.deepEqual(r.entries.map((e) => e.exact_keyword), ['a keyword', 'b keyword']);
  assert.equal(r.aiError, 'OpenAI 429');
});

test('empty box: AI discovery (ticked or not); bad typed input is an error, not a fallback to the AI', async () => {
  const { calls, aiPlan } = ai(['site keyword']);
  const r = await planBatchKeywords({ text: ' \n, ', aiSuggest: false, aiPlan, aiCount: 4 });
  assert.equal(r.path, 'ai-discovery');
  assert.deepEqual(calls, [{ seed: null, count: 4 }]);
  assert.equal(r.entries[0].exact_keyword, undefined);
  const tooMany = await planBatchKeywords({ text: Array.from({ length: 21 }, (_, i) => `kw ${i}`).join(','), aiSuggest: true, aiPlan });
  assert.match(tooMany.error, /At most 20/);
  assert.equal(calls.length, 1, 'never falls back to the AI');
});

test('isRewordingOf: a reworded keyword vs a genuinely different one', () => {
  assert.equal(isRewordingOf('how to use trigger events for B2B outreach', 'How to Use Trigger Events to Make B2B Outreach More Relevant'), true);
  assert.equal(isRewordingOf('cold email deliverability checklist', 'How to Use Trigger Events to Make B2B Outreach More Relevant'), false);
});
