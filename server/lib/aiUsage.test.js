import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage, costUsd, withPageUsage, recordUsage, currentPageUsage } from './aiUsage.js';
import { generateText, resolveStageRouting, stageTier } from './aiProvider.js';

function fakeOpenAIClient({ chunks = ['Hi'], usage, capture } = {}) {
  return {
    chat: {
      completions: {
        create: async (params) => {
          capture?.(params);
          return {
            async *[Symbol.asyncIterator]() {
              for (const text of chunks) yield { choices: [{ delta: { content: text } }] };
              if (usage) yield { choices: [], usage };
            },
          };
        },
      },
    },
  };
}

test('normalizeUsage reads both Chat Completions and Responses usage shapes', () => {
  assert.deepEqual(
    normalizeUsage({ prompt_tokens: 3000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 2048 }, completion_tokens_details: { reasoning_tokens: 100 } }),
    { inputTokens: 3000, cachedTokens: 2048, cacheWriteTokens: 0, outputTokens: 500, reasoningTokens: 100 }
  );
  assert.deepEqual(normalizeUsage({ input_tokens: 10, output_tokens: 5 }), { inputTokens: 10, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 });
  assert.equal(normalizeUsage(null), null);
});

test('costUsd prices uncached, cached, cache-write and output tokens once each, plus web searches', () => {
  const u = { inputTokens: 1_000_000, cachedTokens: 400_000, cacheWriteTokens: 100_000, outputTokens: 1_000_000, reasoningTokens: 0 };
  // gpt-6.1-terra: 500k x $1 + 400k x $0.05 + 100k x $1.25 + 1M x $5
  assert.equal(costUsd('gpt-6.1-terra', u).toFixed(4), (0.5 + 0.02 + 0.125 + 5).toFixed(4));
  assert.equal(costUsd('gpt-6.1-terra', u, { webSearches: 3 }).toFixed(4), (0.5 + 0.02 + 0.125 + 5 + 0.03).toFixed(4));
  assert.equal(costUsd('some-unknown-model', u), null);
});

test('withPageUsage tallies every call made inside it, including nested async work', async () => {
  let tallyInside;
  await withPageUsage('test', async () => {
    recordUsage({ stage: 'content-writing', model: 'gpt-6.1-terra', usage: { prompt_tokens: 1000, completion_tokens: 100 } });
    await new Promise((r) => setTimeout(r, 1));
    recordUsage({ stage: 'faq-generation', model: 'gpt-6.1-terra', usage: { prompt_tokens: 1000, completion_tokens: 100 } });
    tallyInside = currentPageUsage();
  });
  assert.equal(tallyInside.calls, 2);
  assert.equal(tallyInside.inputTokens, 2000);
  assert.equal(tallyInside.byStage['content-writing'].calls, 1);
  assert.equal(currentPageUsage(), null, 'no tally outside the scope');
});

test('generateText asks OpenAI for usage, records it, and passes prompt_cache_key through', async () => {
  let params;
  let tally;
  const openaiClient = fakeOpenAIClient({ chunks: ['a', 'b'], usage: { prompt_tokens: 2000, completion_tokens: 50 }, capture: (p) => (params = p) });
  const text = await withPageUsage('t', async () => {
    const out = await generateText({ prompt: 'p', maxTokens: 10, provider: 'openai', model: 'gpt-6.1-terra', stage: 'content-writing', openaiClient, cacheKey: 'pseo-entry-1' });
    tally = currentPageUsage();
    return out;
  });
  assert.equal(text, 'ab');
  assert.deepEqual(params.stream_options, { include_usage: true });
  assert.equal(params.prompt_cache_key, 'pseo-entry-1');
  assert.equal(tally.calls, 1);
  assert.equal(tally.inputTokens, 2000);
});

test('stage routing is off by default: project model, no reasoning_effort sent', async () => {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith('PSEO_MODEL_') || k.startsWith('PSEO_REASONING_')) delete process.env[k];
  try {
    let params;
    const openaiClient = fakeOpenAIClient({ capture: (p) => (params = p) });
    await generateText({ prompt: 'p', maxTokens: 10, provider: 'openai', model: 'gpt-5.6-terra', stage: 'knowledge-extraction', openaiClient });
    assert.equal(params.model, 'gpt-5.6-terra');
    assert.equal('reasoning_effort' in params, false);
    assert.equal('prompt_cache_key' in params, false);
  } finally {
    process.env = saved;
  }
});

test('resolveStageRouting applies per-tier model and reasoning overrides, and ignores invalid values', () => {
  const env = { PSEO_MODEL_LIGHT: 'gpt-6-luna', PSEO_MODEL_WRITING: 'gpt-6.1-terra', PSEO_REASONING_WRITING: 'low', PSEO_MODEL_PLANNING: 'gpt-4o', PSEO_REASONING_PLANNING: 'turbo' };
  assert.deepEqual(resolveStageRouting('knowledge-extraction', 'gpt-5.6-terra', env), { model: 'gpt-6-luna', reasoningEffort: null });
  assert.deepEqual(resolveStageRouting('content-writing', 'gpt-5.6-terra', env), { model: 'gpt-6.1-terra', reasoningEffort: 'low' });
  assert.deepEqual(resolveStageRouting('faq-generation', 'gpt-5.6-sol', env), { model: 'gpt-6.1-terra', reasoningEffort: 'low' });
  assert.deepEqual(resolveStageRouting('page-planning', 'gpt-5.6-terra', env), { model: 'gpt-5.6-terra', reasoningEffort: null }, 'unknown model / effort ignored');
  assert.deepEqual(resolveStageRouting('keyword-planning', 'gpt-5.6-terra', env), { model: 'gpt-5.6-terra', reasoningEffort: null }, 'untiered stage untouched');
  assert.equal(stageTier('conclusion-generation'), 'writing');
});

test('stage routing never touches the Claude path', async () => {
  const saved = { ...process.env };
  process.env.PSEO_MODEL_WRITING = 'gpt-6.1-terra';
  try {
    let params;
    const anthropicClient = {
      messages: {
        stream: async (p) => {
          params = p;
          return { async *[Symbol.asyncIterator]() { yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } }; } };
        },
      },
    };
    await generateText({ prompt: 'p', maxTokens: 10, provider: 'claude', model: 'claude-sonnet-4-6', stage: 'content-writing', anthropicClient });
    assert.equal(params.model, 'claude-sonnet-4-6');
  } finally {
    process.env = saved;
  }
});

function fakeResponsesClient({ deltas = ['Hi'], usage, capture } = {}) {
  return {
    chat: { completions: { create: async () => assert.fail('Chat Completions must not be used when cacheParts are given') } },
    responses: {
      create: async (params) => {
        capture?.(params);
        return {
          async *[Symbol.asyncIterator]() {
            for (const delta of deltas) yield { type: 'response.output_text.delta', delta };
            yield { type: 'response.completed', response: { usage } };
          },
        };
      },
    },
  };
}

test('cacheParts: uses the Responses API with explicit breakpoints after each reusable part, implicit off, and records usage', async () => {
  let params;
  let tally;
  const openaiClient = fakeResponsesClient({
    deltas: ['<p>', 'ok</p>'],
    usage: { input_tokens: 2000, output_tokens: 100, input_tokens_details: { cached_tokens: 1500, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 10 } },
    capture: (p) => (params = p),
  });
  const parts = ['SHARED PREFIX\n', 'SECTION RULES', '\n\nLength budget for THIS section: 200'];
  const text = await withPageUsage('t', async () => {
    const out = await generateText({ prompt: parts.join(''), cacheParts: parts, maxTokens: 50, provider: 'openai', model: 'gpt-6.1-terra', stage: 'content-writing', openaiClient, cacheKey: 'pseo-entry-1' });
    tally = currentPageUsage();
    return out;
  });
  assert.equal(text, '<p>ok</p>');
  assert.deepEqual(params.prompt_cache_options, { mode: 'explicit' });
  assert.equal(params.max_output_tokens, 50);
  assert.equal(params.store, false);
  const content = params.input[0].content;
  assert.deepEqual(content.map((c) => c.text), parts, 'same text, split into parts');
  assert.deepEqual(content.map((c) => Boolean(c.prompt_cache_breakpoint)), [true, true, false]);
  assert.equal(tally.cachedTokens, 1500);
});

test('cacheParts that do not add up to the prompt fall back to Chat Completions', async () => {
  let used = null;
  const openaiClient = {
    chat: { completions: { create: async () => ((used = 'chat'), { async *[Symbol.asyncIterator]() { yield { choices: [{ delta: { content: 'x' } }] }; } }) } },
    responses: { create: async () => assert.fail('must not use Responses') },
  };
  await generateText({ prompt: 'abc', cacheParts: ['a', 'X'], maxTokens: 5, provider: 'openai', model: 'gpt-6.1-terra', openaiClient });
  assert.equal(used, 'chat');
});

test('cacheParts: a rejected Responses call falls back to Chat Completions so the page is still written', async () => {
  const openaiClient = {
    responses: { create: async () => { throw new Error('400 Unknown parameter: prompt_cache_options'); } },
    chat: { completions: { create: async () => ({ async *[Symbol.asyncIterator]() { yield { choices: [{ delta: { content: 'fallback' } }] }; } }) } },
  };
  const parts = ['A\n', 'B'];
  const out = await generateText({ prompt: 'A\nB', cacheParts: parts, maxTokens: 5, provider: 'openai', model: 'gpt-6.1-terra', openaiClient });
  assert.equal(out, 'fallback');
});

test('Flex: page-generation stages are sent at service_tier=flex only when PSEO_SERVICE_TIER=flex, and cost half', async () => {
  const { resolveServiceTier } = await import('./aiProvider.js');
  assert.equal(resolveServiceTier('content-writing', {}), null);
  assert.equal(resolveServiceTier('content-writing', { PSEO_SERVICE_TIER: 'flex' }), 'flex');
  assert.equal(resolveServiceTier('keyword-planning', { PSEO_SERVICE_TIER: 'flex' }), null, 'interactive stage never flex');
  const u = { inputTokens: 1_000_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  assert.equal(costUsd('gpt-6.1-terra', u, { serviceTier: 'flex' }), 0.5);
});

test('Flex: a 429 (no capacity) is retried once at the standard tier', async () => {
  const saved = process.env.PSEO_SERVICE_TIER;
  process.env.PSEO_SERVICE_TIER = 'flex';
  try {
    const tiers = [];
    const openaiClient = {
      chat: {
        completions: {
          create: async (p) => {
            tiers.push(p.service_tier ?? 'standard');
            if (p.service_tier === 'flex') throw Object.assign(new Error('Resource unavailable'), { status: 429 });
            return { async *[Symbol.asyncIterator]() { yield { choices: [{ delta: { content: 'ok' } }] }; } };
          },
        },
      },
    };
    const out = await generateText({ prompt: 'p', maxTokens: 5, provider: 'openai', model: 'gpt-6.1-terra', stage: 'content-writing', openaiClient });
    assert.equal(out, 'ok');
    assert.deepEqual(tiers, ['flex', 'standard']);
  } finally {
    if (saved === undefined) delete process.env.PSEO_SERVICE_TIER;
    else process.env.PSEO_SERVICE_TIER = saved;
  }
});
