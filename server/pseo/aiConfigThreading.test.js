import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeUserInput } from './inputAnalyzer.js';
import { generatePlan } from './plannerAgent.js';
import { planPage } from './pagePlanner.js';
import { writePageContent, regeneratePiece } from './contentWriter.js';
import { extractKnowledgeBase } from './knowledgeExtraction.js';

// Proves the actual product requirement end to end: a project's selected AI
// provider/model reaches EVERY PSEO stage that makes an LLM call — not just
// aiProvider.js's own routing (covered in server/lib/aiProvider.test.js).
// Each stage function accepts an optional `aiConfig` (`{ provider, model,
// generateTextImpl }`) — `generateTextImpl` is a DI seam that exists ONLY for
// this kind of test (every production call site omits it and gets the real
// generateText() from server/lib/aiProvider.js); injecting a fake here lets
// this file assert exactly what { provider, model, stage } each stage passed
// through, with zero real network/API calls and zero Claude/OpenAI credits
// spent. This is also what proves "OpenAI selected -> no Claude call, Claude
// selected -> no OpenAI call" one level up from aiProvider.js's own routing
// tests: nothing in any of these 5 stage files ever imports the Anthropic/
// OpenAI SDKs directly (see CLAUDE.md's "audit all AI calls" list) — they
// only ever reach the network through generateText()/generateTextImpl,
// which this test intercepts completely.

function capturingImpl(returnText, capture) {
  return async (args) => {
    capture(args);
    return returnText;
  };
}

test('inputAnalyzer.analyzeUserInput() threads aiConfig into generateText', async () => {
  let captured = null;
  const generateTextImpl = capturingImpl('{"type":"problem_solution_question","components":null,"reasoning":"ok"}', (a) => (captured = a));

  await analyzeUserInput('how to grow a business', { provider: 'openai', model: 'gpt-5.6-luna', generateTextImpl });

  assert.equal(captured.provider, 'openai');
  assert.equal(captured.model, 'gpt-5.6-luna');
  assert.equal(captured.stage, 'input-analysis');
});

test('inputAnalyzer.analyzeUserInput() with no aiConfig passes provider/model through as undefined (env/default fallback, unchanged back-compat behavior)', async () => {
  let captured = null;
  const generateTextImpl = capturingImpl('{"type":"problem_solution_question","components":null,"reasoning":"ok"}', (a) => (captured = a));
  await analyzeUserInput('how to grow a business', { generateTextImpl });
  assert.equal(captured.provider, undefined);
  assert.equal(captured.model, undefined);
});

test('plannerAgent.generatePlan() threads aiConfig into generateText', async () => {
  let captured = null;
  const generateTextImpl = capturingImpl(
    '[{"keyword":"k","topic":"t","page_type":"blog","seo_notes":"s","geo_notes":"g","aeo_notes":"a"}]',
    (a) => (captured = a)
  );
  const project = { company_name: 'Acme', live_url: null, company_data: null, scraped_text: null };

  const entries = await generatePlan(project, 1, [], null, null, null, { provider: 'claude', model: 'claude-sonnet-4-6', generateTextImpl });

  assert.equal(captured.provider, 'claude');
  assert.equal(captured.model, 'claude-sonnet-4-6');
  assert.equal(captured.stage, 'keyword-planning');
  assert.equal(entries.length, 1);
});

test('pagePlanner.planPage() threads aiConfig into generateText', async () => {
  let captured = null;
  const blueprintJson = JSON.stringify({
    pageType: 'blog',
    metaTitle: 't',
    metaDescription: 'd',
    primaryKeyword: 'k',
    secondaryKeywords: [],
    answerFirst: 'a',
    outline: [],
    faq: [],
    internalLinks: [],
    externalCitations: [],
    cta: {},
  });
  const generateTextImpl = capturingImpl(blueprintJson, (a) => (captured = a));

  const blueprint = await planPage({
    entry: { keyword: 'k', topic: 't', page_type: 'blog' },
    companyData: '',
    siteProfile: {},
    competitorInsights: null,
    aiConfig: { provider: 'openai', model: 'gpt-5.6-terra', generateTextImpl },
  });

  assert.equal(captured.provider, 'openai');
  assert.equal(captured.model, 'gpt-5.6-terra');
  assert.equal(captured.stage, 'page-planning');
  assert.equal(blueprint.pageType, 'blog');
});

test('contentWriter.writePageContent() threads aiConfig into generateText (section-writing call) — content.answerFirst is no longer a separate AI stage at all', async () => {
  let captured = null;
  const generateTextImpl = capturingImpl('<p>Section body.</p>', (a) => (captured = a));

  const content = await writePageContent({
    blueprint: { pageType: 'blog', primaryKeyword: 'k', metaTitle: 't', outline: [{ heading: 'A Section', level: 'h2', keyPoints: [] }], faq: [] },
    companyData: '',
    siteProfile: {},
    aiConfig: { provider: 'openai', model: 'gpt-5.6-sol', generateTextImpl },
  });

  assert.equal(captured.provider, 'openai');
  assert.equal(captured.model, 'gpt-5.6-sol');
  assert.equal(captured.stage, 'content-writing');
  assert.equal(content.answerFirst, null);
  assert.ok(content.sections[0].bodyHtml.includes('Section body.'));
});

test('contentWriter.regeneratePiece() threads aiConfig into generateText', async () => {
  let captured = null;
  const generateTextImpl = capturingImpl('<p>Revised section text.</p>', (a) => (captured = a));

  const result = await regeneratePiece({
    pieceType: 'section',
    existing: { heading: 'H', bodyHtml: '<p>old</p>' },
    instruction: 'make it shorter',
    blueprint: { primaryKeyword: 'k', internalLinks: [] },
    companyData: '',
    siteProfile: {},
    aiConfig: { provider: 'claude', generateTextImpl },
  });

  assert.equal(captured.provider, 'claude');
  assert.equal(captured.stage, 'section-regeneration');
  assert.ok(result.bodyHtml.includes('Revised section text.'));
});

test('knowledgeExtraction.extractKnowledgeBase() threads aiConfig into generateText', async () => {
  let captured = null;
  const generateTextImpl = capturingImpl('{"companyName":"Acme"}', (a) => (captured = a));

  const kb = await extractKnowledgeBase({
    companyData: 'Acme sells widgets.',
    scrapedText: null,
    siteProfile: null,
    aiConfig: { provider: 'openai', model: 'gpt-5.6-luna', generateTextImpl },
  });

  assert.equal(captured.provider, 'openai');
  assert.equal(captured.model, 'gpt-5.6-luna');
  assert.equal(captured.stage, 'knowledge-extraction');
  assert.equal(kb.companyName, 'Acme');
});

test('knowledgeExtraction.extractKnowledgeBase() with no company data/scraped text never calls generateText at all (unchanged behavior)', async () => {
  const generateTextImpl = () => assert.fail('must not call the AI provider when there is nothing to extract from');
  const kb = await extractKnowledgeBase({ companyData: null, scrapedText: null, siteProfile: null, aiConfig: { generateTextImpl } });
  assert.equal(kb.companyName, null);
});

test('knowledgeExtraction.extractKnowledgeBase() reuses the parsed extraction for identical company data (one AI call), but not for changed data', async () => {
  const { clearKnowledgeBaseCache } = await import('./knowledgeExtraction.js');
  clearKnowledgeBaseCache();
  let calls = 0;
  const generateTextImpl = async () => (calls++, JSON.stringify({ companyName: 'Acme Cache Co', services: [{ name: 'Leads' }] }));
  const aiConfig = { provider: 'openai', model: 'gpt-6.1-terra', generateTextImpl };
  const first = await extractKnowledgeBase({ companyData: 'Acme Cache Co sells leads.', siteProfile: null, aiConfig, useCache: true });
  const second = await extractKnowledgeBase({ companyData: 'Acme Cache Co sells leads.', siteProfile: null, aiConfig, useCache: true });
  assert.equal(calls, 1, 'second page with the same company data makes no AI call');
  assert.deepEqual(second, first);
  await extractKnowledgeBase({ companyData: 'Acme Cache Co sells leads and ads.', siteProfile: null, aiConfig, useCache: true });
  assert.equal(calls, 2, 'changed company data is extracted again');
  clearKnowledgeBaseCache();
});

test('knowledgeExtraction.extractKnowledgeBase() never caches a failed (unparseable) extraction', async () => {
  const { clearKnowledgeBaseCache } = await import('./knowledgeExtraction.js');
  clearKnowledgeBaseCache();
  let calls = 0;
  const generateTextImpl = async () => (calls++, 'not json');
  const aiConfig = { provider: 'openai', model: 'gpt-6.1-terra', generateTextImpl };
  await extractKnowledgeBase({ companyData: 'Broken Co', siteProfile: null, aiConfig, useCache: true });
  await extractKnowledgeBase({ companyData: 'Broken Co', siteProfile: null, aiConfig, useCache: true });
  assert.equal(calls, 2);
  clearKnowledgeBaseCache();
});
