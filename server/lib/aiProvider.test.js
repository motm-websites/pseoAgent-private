import test from 'node:test';
import assert from 'node:assert/strict';
import { generateText, AI_MODELS, AI_PROVIDERS, isValidProvider, isValidModel, validateProviderModel } from './aiProvider.js';

// DI-based — no real Anthropic/OpenAI call is ever made here. Every test
// injects a fake client (anthropicClient/openaiClient) and/or forces
// `provider`/`model` directly, exercising the exact same routing/
// accumulation/validation code real call sites hit, without depending on
// process.env or the network. Covers the AI-provider-as-a-product-feature
// checklist: provider selection, model selection, validation, streaming
// accumulation for both providers, no cross-provider fallback, and clear
// provider-labeled errors on failure.

function fakeAnthropicClient({ chunks = ['Hello', ' world'], capture, throwError } = {}) {
  return {
    messages: {
      stream: async (params) => {
        if (capture) capture(params);
        if (throwError) throw throwError;
        return {
          async *[Symbol.asyncIterator]() {
            for (const text of chunks) {
              yield { type: 'content_block_delta', delta: { type: 'text_delta', text } };
            }
            yield { type: 'message_stop' }; // non-text event must be ignored, not accumulated
          },
        };
      },
    },
  };
}

function fakeOpenAIClient({ chunks = ['Hello', ' world'], capture, throwError } = {}) {
  return {
    chat: {
      completions: {
        create: async (params) => {
          if (capture) capture(params);
          if (throwError) throw throwError;
          return {
            async *[Symbol.asyncIterator]() {
              for (const text of chunks) {
                yield { choices: [{ delta: { content: text } }] };
              }
              yield { choices: [{ delta: {}, finish_reason: 'stop' }] }; // no delta content must be skipped
            },
          };
        },
      },
    },
  };
}

// ---- 1/2/6/7: provider + model selection, streaming accumulation ----

test('routes to OpenAI GPT-6.1 Terra by default when no provider is specified', async () => {
  const saved = { p: process.env.AI_PROVIDER, m: process.env.OPENAI_MODEL };
  delete process.env.AI_PROVIDER;
  delete process.env.OPENAI_MODEL;
  try {
    let captured = null;
    const anthropicClient = fakeAnthropicClient({ capture: () => assert.fail('Claude must not be called when no provider is specified') });
    const openaiClient = fakeOpenAIClient({ chunks: ['GPT', ' says hi'], capture: (p) => (captured = p) });

    const result = await generateText({ prompt: 'hi', maxTokens: 123, anthropicClient, openaiClient });

    assert.equal(result, 'GPT says hi');
    assert.equal(captured.model, 'gpt-6.1-terra');
  } finally {
    if (saved.p !== undefined) process.env.AI_PROVIDER = saved.p;
    if (saved.m !== undefined) process.env.OPENAI_MODEL = saved.m;
  }
});

test('routes to OpenAI when provider="openai" is explicit, with the requested model', async () => {
  let captured = null;
  const openaiClient = fakeOpenAIClient({ chunks: ['GPT', ' says hi'], capture: (p) => (captured = p) });
  const anthropicClient = fakeAnthropicClient({ capture: () => assert.fail('Anthropic client must not be called when provider is OpenAI') });

  const result = await generateText({ prompt: 'hi', maxTokens: 456, provider: 'openai', model: 'gpt-5.6-sol', anthropicClient, openaiClient });

  assert.equal(result, 'GPT says hi');
  assert.equal(captured.model, 'gpt-5.6-sol');
  assert.equal(captured.max_completion_tokens, 456);
  assert.equal('max_tokens' in captured, false);
  assert.equal(captured.stream, true);
});

test('OpenAI model defaults to gpt-6.1-terra when provider is given without a model', async () => {
  let captured = null;
  const openaiClient = fakeOpenAIClient({ capture: (p) => (captured = p) });
  const savedModel = process.env.OPENAI_MODEL;
  delete process.env.OPENAI_MODEL;
  try {
    await generateText({ prompt: 'hi', maxTokens: 10, provider: 'openai', openaiClient });
  } finally {
    if (savedModel !== undefined) process.env.OPENAI_MODEL = savedModel;
  }
  assert.equal(captured.model, 'gpt-6.1-terra');
});

test('Claude stream accumulation only reads text_delta content_block_delta events, ignoring others', async () => {
  const anthropicClient = fakeAnthropicClient({ chunks: ['a', 'b', 'c'] });
  const result = await generateText({ prompt: 'hi', maxTokens: 10, provider: 'claude', anthropicClient });
  assert.equal(result, 'abc');
});

test('OpenAI stream accumulation skips chunks with no delta content', async () => {
  const openaiClient = fakeOpenAIClient({ chunks: ['a', 'b', 'c'] });
  const result = await generateText({ prompt: 'hi', maxTokens: 10, provider: 'openai', openaiClient });
  assert.equal(result, 'abc');
});

// ---- 3/4/5: validation ----

test('AI_MODELS / AI_PROVIDERS registry shape', () => {
  assert.deepEqual(AI_PROVIDERS, ['openai', 'claude']);
  assert.equal(AI_MODELS.claude.length, 1);
  assert.equal(AI_MODELS.claude[0].id, 'claude-sonnet-4-6');
  assert.deepEqual(
    AI_MODELS.openai.map((m) => m.id),
    ['gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']
  );
});

test('isValidProvider / isValidModel', () => {
  assert.equal(isValidProvider('openai'), true);
  assert.equal(isValidProvider('claude'), true);
  assert.equal(isValidProvider('gemini'), false);
  assert.equal(isValidModel('openai', 'gpt-5.6-terra'), true);
  assert.equal(isValidModel('openai', 'gpt-4o'), false);
  assert.equal(isValidModel('claude', 'claude-sonnet-4-6'), true);
  assert.equal(isValidModel('claude', 'gpt-5.6-terra'), false);
});

test('validateProviderModel: invalid provider', () => {
  const { valid, error } = validateProviderModel('gemini', null);
  assert.equal(valid, false);
  assert.match(error, /Unknown AI provider "gemini"/);
});

test('validateProviderModel: invalid model for a valid provider', () => {
  const { valid, error } = validateProviderModel('openai', 'gpt-4o');
  assert.equal(valid, false);
  assert.match(error, /Unknown model "gpt-4o" for provider "openai"/);
});

test('validateProviderModel: valid provider with no model is valid (falls back to that provider\'s default)', () => {
  assert.equal(validateProviderModel('openai', undefined).valid, true);
  assert.equal(validateProviderModel('claude', null).valid, true);
});

test('validateProviderModel: valid provider + valid model combination', () => {
  assert.equal(validateProviderModel('openai', 'gpt-5.6-luna').valid, true);
  assert.equal(validateProviderModel('claude', 'claude-sonnet-4-6').valid, true);
});

test('generateText throws (never calls a client) when an explicit invalid provider is passed', async () => {
  const anthropicClient = fakeAnthropicClient({ capture: () => assert.fail('must not reach the network with an invalid provider') });
  const openaiClient = fakeOpenAIClient({ capture: () => assert.fail('must not reach the network with an invalid provider') });
  await assert.rejects(
    () => generateText({ prompt: 'hi', maxTokens: 10, provider: 'gemini', anthropicClient, openaiClient }),
    /Unknown AI provider "gemini"/
  );
});

test('generateText throws (never calls a client) when an explicit invalid model is passed for a valid provider', async () => {
  const openaiClient = fakeOpenAIClient({ capture: () => assert.fail('must not reach the network with an invalid model') });
  await assert.rejects(
    () => generateText({ prompt: 'hi', maxTokens: 10, provider: 'openai', model: 'gpt-4o', openaiClient }),
    /Unknown model "gpt-4o" for provider "openai"/
  );
});

// ---- 11: no automatic cross-provider fallback ----

test('OpenAI selected never falls back to calling the Anthropic client, even on failure', async () => {
  const openaiClient = fakeOpenAIClient({ throwError: new Error('insufficient credits') });
  const anthropicClient = fakeAnthropicClient({ capture: () => assert.fail('must never call Claude as a fallback when OpenAI fails') });
  await assert.rejects(() => generateText({ prompt: 'hi', maxTokens: 10, provider: 'openai', anthropicClient, openaiClient }), /OpenAI request failed/);
});

test('Claude selected never falls back to calling the OpenAI client, even on failure', async () => {
  const anthropicClient = fakeAnthropicClient({ throwError: new Error('insufficient credits') });
  const openaiClient = fakeOpenAIClient({ capture: () => assert.fail('must never call OpenAI as a fallback when Claude fails') });
  await assert.rejects(() => generateText({ prompt: 'hi', maxTokens: 10, provider: 'claude', anthropicClient, openaiClient }), /Claude request failed/);
});

// ---- 13/14/15: provider failure (a missing/invalid API key manifests as
// exactly this shape — the SDK client throws at call time, not construction)
// produces a clear, provider-labeled error, never a bare/ambiguous one. ----

test('a Claude client failure (e.g. missing/invalid API key or no credits) is wrapped as a clear "Claude request failed: ..." error', async () => {
  const anthropicClient = fakeAnthropicClient({ throwError: new Error('401 Incorrect API key provided') });
  await assert.rejects(() => generateText({ prompt: 'hi', maxTokens: 10, provider: 'claude', anthropicClient }), /^Error: Claude request failed: 401 Incorrect API key provided$/);
});

test('an OpenAI client failure (e.g. missing/invalid API key or no credits) is wrapped as a clear "OpenAI request failed: ..." error', async () => {
  const openaiClient = fakeOpenAIClient({ throwError: new Error('insufficient_quota') });
  await assert.rejects(() => generateText({ prompt: 'hi', maxTokens: 10, provider: 'openai', openaiClient }), /^Error: OpenAI request failed: insufficient_quota$/);
});

// ---- backwards compatibility: AI_PROVIDER env var still works for a caller
// that passes no explicit provider at all (an older request/caller). ----

test('AI_PROVIDER env var selects the provider when `provider` is not passed explicitly', async () => {
  const prev = process.env.AI_PROVIDER;
  try {
    process.env.AI_PROVIDER = 'openai';
    let usedOpenAI = false;
    const openaiClient = fakeOpenAIClient({ capture: () => (usedOpenAI = true) });
    const anthropicClient = fakeAnthropicClient({ capture: () => assert.fail('must not call Anthropic') });
    await generateText({ prompt: 'hi', maxTokens: 10, anthropicClient, openaiClient });
    assert.equal(usedOpenAI, true);
  } finally {
    if (prev === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = prev;
  }
});

test('an explicit `provider` argument overrides AI_PROVIDER', async () => {
  const prev = process.env.AI_PROVIDER;
  try {
    process.env.AI_PROVIDER = 'openai';
    let usedClaude = false;
    const anthropicClient = fakeAnthropicClient({ capture: () => (usedClaude = true) });
    const openaiClient = fakeOpenAIClient({ capture: () => assert.fail('must not call OpenAI when provider="claude" is explicit') });
    await generateText({ prompt: 'hi', maxTokens: 10, provider: 'claude', anthropicClient, openaiClient });
    assert.equal(usedClaude, true);
  } finally {
    if (prev === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = prev;
  }
});

test('stage label is optional and defaults to "unspecified" without affecting behavior', async () => {
  const anthropicClient = fakeAnthropicClient({ chunks: ['ok'] });
  const result = await generateText({ prompt: 'hi', maxTokens: 10, provider: 'claude', anthropicClient });
  assert.equal(result, 'ok');
});
