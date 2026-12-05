import test from 'node:test';
import assert from 'node:assert/strict';
import { statsEnabled, collectPageStats, statsToReuse, statsStep } from './pageStats.js';
import { writePageContent, regeneratePiece } from './contentWriter.js';
import { planPage, normalizeOutlineStats, minStatsToPlace } from './pagePlanner.js';
import { validatePage } from './seoValidation.js';

const STATS = [
  { id: 's1', value: '57%', label: 'MSMEs selling mainly B2B', sentence: 'About 57% of the enterprises directed 50% or more sales to B2B.', sourceUrl: 'https://icrier.org/pdf/survey.pdf', sourceTitle: 'Annual Survey of MSMEs', publishedDate: '2025-03-01' },
  { id: 's2', value: 'Rs. 6.14 lakh crore', label: 'Auto-component turnover FY24', sentence: "The sector's turnover in FY24 was Rs. 6.14 lakh crore.", sourceUrl: 'https://www.pib.gov.in/x', sourceTitle: 'PIB', publishedDate: null },
];

function withFlag(value, fn) {
  const before = process.env.PSEO_STATS_ENABLED;
  if (value === undefined) delete process.env.PSEO_STATS_ENABLED;
  else process.env.PSEO_STATS_ENABLED = value;
  return Promise.resolve(fn()).finally(() => {
    if (before === undefined) delete process.env.PSEO_STATS_ENABLED;
    else process.env.PSEO_STATS_ENABLED = before;
  });
}

// ---- pageStats.js: flag, provider gate, never throws, retry reuse ----

test('stats are OFF by default and only "true" turns them on', () =>
  withFlag(undefined, async () => {
    assert.equal(statsEnabled(), false);
    process.env.PSEO_STATS_ENABLED = '1';
    assert.equal(statsEnabled(), false);
    process.env.PSEO_STATS_ENABLED = 'true';
    assert.equal(statsEnabled(), true);
  }));

// A project that turned on "Data-backed statistics & charts".
const WANTS_STATS = { content_preferences: { stats: true }, ai_provider: 'openai' };

test('collectPageStats: null when off, not on openai, or the project option is off — no search in any case', () =>
  withFlag(undefined, async () => {
    let calls = 0;
    const deps = { searchStats: async () => (calls++, { stats: [] }), verifyStats: async () => ({ stats: [] }) };
    assert.equal(await collectPageStats({ project: WANTS_STATS, entry: { keyword: 'k' }, aiConfig: { provider: 'openai' }, deps }), null, 'master switch off');
    process.env.PSEO_STATS_ENABLED = 'true';
    assert.equal(await collectPageStats({ project: WANTS_STATS, entry: { keyword: 'k' }, aiConfig: { provider: 'claude' }, deps }), null, 'not on OpenAI');
    assert.equal(await collectPageStats({ project: {}, entry: { keyword: 'k' }, aiConfig: { provider: 'openai' }, deps }), null, 'project option off');
    assert.equal(calls, 0);
  }));

test('collectPageStats: blocks the ranking competitors and the client site, then returns only verified stats', () =>
  withFlag('true', async () => {
    let searchArgs;
    const deps = {
      searchStats: async (args) => ((searchArgs = args), { stats: STATS }),
      verifyStats: async ({ stats }) => ({ stats: stats.slice(0, 1) }),
    };
    const out = await collectPageStats({
      project: { ...WANTS_STATS, source_url: 'https://client.example/' },
      entry: { keyword: 'b2b leads', topic: 'Lead generation' },
      aiConfig: { provider: 'openai', model: 'gpt-5.6-terra' },
      competitorInsights: { topOrganic: [{ link: 'https://rival-agency.example/x' }, { link: 'https://www.reuters.com/y' }] },
      deps,
    });
    assert.deepEqual(out.map((s) => s.id), ['s1']);
    assert.equal(searchArgs.provider, 'openai');
    assert.equal(searchArgs.model, 'gpt-5.6-terra');
    assert.ok(searchArgs.blockedDomains.includes('rival-agency.example'));
    assert.ok(searchArgs.blockedDomains.includes('client.example'));
    assert.ok(!searchArgs.blockedDomains.includes('reuters.com'));
  }));

test('collectPageStats: any error means no stats ([]), never a thrown error', () =>
  withFlag('true', async () => {
    const out = await collectPageStats({ project: WANTS_STATS, entry: { keyword: 'k' }, aiConfig: { provider: 'openai' }, deps: { searchStats: async () => { throw new Error('401 invalid_api_key'); } } });
    assert.deepEqual(out, []);
  }));

test('quality retry reuses attempt 1 stats and never searches again', async () => {
  assert.equal(statsToReuse(1, undefined), undefined, 'attempt 1 researches');
  assert.equal(statsToReuse(2, { stats: STATS }), STATS, 'attempt 2 reuses');
  assert.equal(statsToReuse(2, {}), null, 'attempt 1 had none -> none, no search');
  let searches = 0;
  const collect = async () => (searches++, STATS);
  assert.equal(await statsStep({ reuseStats: STATS, collect }), STATS);
  assert.equal(await statsStep({ reuseStats: null, collect }), null);
  assert.equal(searches, 0);
  assert.equal(await statsStep({ reuseStats: undefined, collect }), STATS);
  assert.equal(searches, 1);
});

// ---- pagePlanner.js: stats are planned into the outline ----

const PLANNER_JSON = JSON.stringify({
  pageType: 'guide',
  metaTitle: 'How Do Indian B2B Firms Generate Leads?',
  outline: [
    { heading: 'A', level: 'h2', stats: ['S2', 'S9'] },
    { heading: 'B', level: 'h2', stats: ['s2', 's1'] },
    { heading: 'C', level: 'h2' },
  ],
  faq: [],
});

async function plannerPrompt(stats) {
  let prompt;
  const generateTextImpl = async (a) => ((prompt = a.prompt), PLANNER_JSON);
  const blueprint = await planPage({ entry: { keyword: 'b2b leads' }, companyData: 'Acme', siteProfile: {}, aiConfig: { generateTextImpl }, stats });
  return { prompt, blueprint };
}

test('planner: with stats, the prompt lists them and asks for at least min(3, n) placements via outline "stats" ids', async () => {
  const { prompt, blueprint } = await plannerPrompt(STATS);
  assert.match(prompt, /Verified statistics for this page \(already checked against their sources; the ONLY statistics the page may use\):\n\[S1\] 57% — MSMEs selling mainly B2B \(2025-03-01\)\n\[S2\] Rs\. 6\.14 lakh crore/);
  assert.match(prompt, /14\. Statistics plan: .*Place at least 2 different statistics across the outline/);
  assert.match(prompt, /"dataOrExample": "string or null", "stats": \["S1", \.\.\.\] \}/);
  assert.deepEqual(blueprint.outline.map((e) => e.stats), [['s2'], ['s1'], []], 'unknown S9 dropped, s2 kept only in its first section');
});

test('planner: without stats, the prompt has no stats block, requirement or field', async () => {
  const { prompt, blueprint } = await plannerPrompt(undefined);
  assert.doesNotMatch(prompt, /Verified statistics|Statistics plan|"stats":/);
  assert.equal(blueprint.outline[0].stats.length, 2, 'outline left untouched when there are no stats');
});

test('minStatsToPlace / normalizeOutlineStats edge cases', () => {
  assert.equal(minStatsToPlace([]), 0);
  assert.equal(minStatsToPlace(STATS), 2);
  assert.equal(minStatsToPlace([...STATS, { id: 's3' }, { id: 's4' }]), 3);
  const bp = { outline: [{ heading: 'x', stats: 'S1' }, { heading: 'y' }] };
  assert.deepEqual(normalizeOutlineStats(bp, STATS).outline.map((e) => e.stats), [[], []], 'a non-array value is ignored');
});

// ---- contentWriter.js prompts ----

const BLUEPRINT = {
  pageType: 'guide',
  primaryKeyword: 'b2b lead generation india',
  metaTitle: 'B2B Lead Generation in India',
  outline: [{ heading: 'Why B2B buyers research online', level: 'h2', purpose: 'p', keyPoints: ['k'], dataOrExample: 'a statistic' }],
  faq: [{ question: 'How long does B2B lead generation take?', answerGuidance: 'g' }],
};

async function capturePrompts(stats) {
  const prompts = [];
  const generateTextImpl = async ({ prompt }) => (prompts.push(prompt), '<p>ok</p>');
  await writePageContent({ blueprint: BLUEPRINT, companyData: 'Acme Leads, Pune.', siteProfile: {}, aiConfig: { generateTextImpl }, stats });
  return prompts;
}

test('writer: with stats, section/FAQ/conclusion prompts carry the verified block and the [Sn] rule, not [STAT:]', async () => {
  const prompts = await capturePrompts(STATS);
  assert.ok(prompts.length >= 3);
  for (const p of prompts) {
    assert.match(p, /Verified statistics \(checked against their sources; the ONLY statistics this page may use\):/);
    assert.match(p, /\[S1\] 57% — MSMEs selling mainly B2B \(2025-03-01\)/);
    assert.match(p, /\[S2\] Rs\. 6\.14 lakh crore/);
    assert.match(p, /put its marker, e\.g\. \[S1\], immediately after the sentence that uses it/);
    assert.doesNotMatch(p, /\[STAT:/);
  }
});

test('writer: stats override "avoid statistics" guidance, and a stat cited earlier is marked ALREADY USED later', async () => {
  const prompts = [];
  let call = 0;
  const generateTextImpl = async ({ prompt }) => (prompts.push(prompt), call++ === 0 ? '<p>About 57% sell B2B [S1].</p>' : '<p>ok</p>');
  await writePageContent({ blueprint: BLUEPRINT, companyData: 'Acme', siteProfile: {}, aiConfig: { generateTextImpl }, stats: STATS });
  assert.match(prompts[0], /take priority over any guidance above that says to avoid statistics/);
  assert.doesNotMatch(prompts[0], /ALREADY USED earlier on the page/);
  for (const later of prompts.slice(1)) {
    assert.match(later, /Statistics ALREADY USED earlier on the page \(do not use these again\): \[S1\]\n/);
    assert.doesNotMatch(later, /ALREADY USED[^\n]*\[S2\]/);
  }
  // Prompt caching: every writing call of the page starts with the same prefix.
  const prefixOf = (p) => p.slice(0, p.indexOf('TASK FOR THIS CALL'));
  assert.ok(prefixOf(prompts[0]).includes('[S1] 57% — MSMEs selling mainly B2B (2025-03-01)'));
  for (const later of prompts.slice(1)) assert.equal(prefixOf(later), prefixOf(prompts[0]));
});

test('writer: stats the planner assigned to a section are mandatory in that section only', async () => {
  const prompts = [];
  const generateTextImpl = async ({ prompt }) => (prompts.push(prompt), '<p>ok</p>');
  const blueprint = {
    ...BLUEPRINT,
    outline: [
      { heading: 'One', level: 'h2', purpose: 'p', keyPoints: [], stats: ['s2'] },
      { heading: 'Two', level: 'h2', purpose: 'p', keyPoints: [], stats: [] },
    ],
    faq: [],
  };
  await writePageContent({ blueprint, companyData: 'Acme', siteProfile: {}, aiConfig: { generateTextImpl }, stats: STATS });
  assert.match(prompts[0], /Planned statistics for THIS section \(you MUST use each one here, exactly as given, followed by its marker\): \[S2\] Rs\. 6\.14 lakh crore — Auto-component turnover FY24/);
  assert.doesNotMatch(prompts[1], /Planned statistics for THIS section/);
});

test('writer: without stats, prompts keep the [STAT:] fallback and the illustrative-rows table rule is gone', async () => {
  const prompts = await capturePrompts(undefined);
  assert.match(prompts[0], /\[STAT: <describe precisely what statistic\/data point is needed here>\]/);
  for (const p of prompts) {
    assert.doesNotMatch(p, /Verified statistics/);
    assert.doesNotMatch(p, /5-8 real, useful illustrative rows/);
  }
  assert.match(prompts[0], /the table must contain no numbers at all \(text only\)/);
});

test('regeneratePiece: a section rewrite gets the page stats', async () => {
  let prompt;
  const generateTextImpl = async (a) => ((prompt = a.prompt), '<p>new</p>');
  await regeneratePiece({ pieceType: 'section', existing: { heading: 'H', bodyHtml: '<p>old [S1]</p>' }, instruction: 'shorter', blueprint: BLUEPRINT, companyData: 'Acme', siteProfile: {}, aiConfig: { generateTextImpl }, stats: STATS });
  assert.match(prompt, /Verified statistics/);
  assert.match(prompt, /Keep any existing \[Sn\] markers/);
});

// ---- seoValidation.js: numbers backed by company data OR verified stats ----

function factualErrors(content, companyDataText = 'Acme Leads has served 120 clients since 2015.') {
  const v = validatePage({ content, blueprint: BLUEPRINT, siteProfile: {}, entry: { id: 'e1', keyword: 'b2b lead generation india' }, companyDataText });
  return { errors: v.errors.filter((e) => /unsupported number/.test(e)), v };
}
const page = (sectionHtml, extra = {}) => ({
  meta: { title: 't', description: 'd' },
  sections: [{ heading: 'Why B2B buyers research online', level: 'h2', bodyHtml: sectionHtml }],
  faq: [{ question: 'Q?', answerHtml: '<p>a</p>' }],
  conclusion: { headline: 'Conclusion', bodyHtml: '<p>c</p>' },
  cta: { headline: 'h', bodyHtml: '<p>b</p>' },
  ...extra,
});

test('validation (stats on): numbers from verified stats or company data pass, Indian formats included', () => {
  const { errors } = factualErrors(page('<p>About 57% of MSMEs sell B2B [S1]. Turnover hit Rs 6.14 lakh crore [S2]. We have 120 clients.</p>', { stats: STATS }));
  assert.deepEqual(errors, []);
});

test('validation (stats on): any unsupported number fails the page, including one in the conclusion', () => {
  const { errors, v } = factualErrors(
    page('<p>About 64% of buyers research online. The market is worth ₹2.5 lakh crore.</p>', { stats: STATS, conclusion: { headline: 'Conclusion', bodyHtml: '<p>Firms see 30.1% growth.</p>' } })
  );
  assert.equal(v.valid, false);
  assert.ok(errors.some((e) => e.includes('"64%"')));
  assert.ok(errors.some((e) => /₹2\.5 lakh crore/.test(e)));
  assert.ok(errors.some((e) => e.includes('"30.1%"') && e.includes('conclusion')), 'decimal % read whole, and the conclusion is checked');
});

test('validation (stats on, none found): every number is unsupported; no company data does not skip the check', () => {
  const { errors } = factualErrors(page('<p>Some 64% of buyers research online.</p>', { stats: [] }), '');
  assert.equal(errors.length, 1);
});

test('validation (stats off): unsupported numbers are still only a scored penalty, never a hard failure', () => {
  const { errors, v } = factualErrors(page('<p>About 64% of buyers research online.</p>'));
  assert.deepEqual(errors, []);
  assert.ok(v.factual.issues.some((i) => i.includes('"64%"')));
});

test('writer: section prompts split into shared prefix, section rules and per-section tail for prompt caching', async () => {
  const { splitCacheParts } = await import('./contentWriter.js');
  const calls = [];
  const generateTextImpl = async (args) => (calls.push(args), '<p>ok</p>');
  await writePageContent({ blueprint: BLUEPRINT, companyData: 'Acme Leads, Pune.', siteProfile: {}, aiConfig: { generateTextImpl, cacheKey: 'pseo-entry-x' }, stats: STATS });
  const section = calls.find((c) => c.stage === 'content-writing');
  const faq = calls.find((c) => c.stage === 'faq-generation');
  assert.equal(section.cacheParts.length, 3);
  assert.equal(section.cacheParts.join(''), section.prompt);
  assert.equal(faq.cacheParts.length, 2);
  assert.equal(faq.cacheParts[0], section.cacheParts[0], 'FAQ and section share the same first part');
  assert.equal(section.cacheKey, 'pseo-entry-x');
  assert.deepEqual(splitCacheParts('no markers here'), ['no markers here']);
});
