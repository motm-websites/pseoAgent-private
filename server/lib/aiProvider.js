import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { recordUsage } from './aiUsage.js';

// ============================================================================
// AI provider abstraction — the ONE central place every PSEO stage that needs
// raw LLM text goes through. This is a transport-only concern: given a
// provider, a model, a prompt, and a token budget, get raw text back. It owns
// NOTHING about what that text means — every prompt, JSON parsing/validation,
// retry policy, fallback behavior, and business rule stays exactly where it
// already lived, in each calling PSEO stage file.
//
// Provider/model selection is now a real product feature (not just an env
// var): a project persists its own `ai_provider`/`ai_model`
// (lpb_projects.ai_provider/ai_model), and every PSEO stage call site resolves
// its aiConfig from the project row already in scope, threading it down to
// this module as `{ provider, model }`. AI_PROVIDER/OPENAI_MODEL/
// ANTHROPIC_MODEL env vars remain as the fallback default for any call that
// doesn't pass an explicit provider/model — e.g. an older request, or a test —
// so nothing existing breaks.
//
// Claude path: claude-sonnet-4-6 (only model exposed today), streaming
// (.messages.stream(), never a plain create() — confirmed in this codebase
// that a non-streaming call hangs once a response gets long), accumulating
// content_block_delta/text_delta events.
//
// OpenAI path: the GPT-5.6 family, streaming (chat.completions.create({
// stream: true })), accumulating choices[0].delta.content, and
// max_completion_tokens — NOT max_tokens, which this model family rejects
// outright (confirmed against a real 400 response during this project's own
// POC testing).
// ============================================================================

const LOG = '[pseo-ai]';

// ---- Central model registry (CLAUDE.md-style single source of truth — model
// names/labels are never hardcoded anywhere else in this codebase). ----
export const AI_MODELS = {
  // First entry = the default model every picker preselects (the UI uses
  // models[0]) — GPT-6.1 Terra, the tested best price/quality choice.
  openai: [
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', description: 'Recommended: balanced quality + cost' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', description: 'Highest quality, about 2x the cost of GPT-6.1 Terra' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna', description: 'Lowest cost, for simple extraction tasks' },
    { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', description: 'Older model, most expensive' },
    { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', description: 'Older model' },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', description: 'Older model, cost-sensitive' },
  ],
  // Listed after OpenAI so OpenAI is the provider every picker preselects
  // (the production Anthropic key is dead, see the handover's rule 1).
  claude: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet', description: 'Existing Claude pipeline model' }],
};

// The model every new project and every new batch starts on unless someone
// picks another one: the cost-efficient default (AI_MODELS.openai[0]).
export const DEFAULT_AI_PROVIDER = 'openai';
export const DEFAULT_AI_MODEL = AI_MODELS.openai[0].id;

export const AI_PROVIDERS = Object.keys(AI_MODELS); // ['openai', 'claude']

// The server-side default provider/model, used only when a caller passes
// neither an explicit `provider`/`model` NOR AI_PROVIDER/OPENAI_MODEL/
// ANTHROPIC_MODEL env vars resolve one — i.e. genuine backwards compatibility
// for an older request/caller. NEW project creation from the UI always sends
// an explicit provider/model (pseoRoutes.js's POST /analyze-and-run validates
// this), so this default is never silently relied on for a new project.
const SERVER_DEFAULT_PROVIDER = DEFAULT_AI_PROVIDER;

export function isValidProvider(provider) {
  return Object.prototype.hasOwnProperty.call(AI_MODELS, provider);
}

export function isValidModel(provider, model) {
  return isValidProvider(provider) && AI_MODELS[provider].some((m) => m.id === model);
}

// Returns { valid: true } or { valid: false, error }. `model` is optional —
// omitting it validates the provider alone (the caller will fall back to that
// provider's own default model). Never throws; callers decide whether that
// means a 400 (a route) or a hard error (generateText() itself, below).
export function validateProviderModel(provider, model) {
  if (!isValidProvider(provider)) {
    return { valid: false, error: `Unknown AI provider "${provider}" — expected one of: ${AI_PROVIDERS.join(', ')}` };
  }
  if (model != null && model !== '' && !isValidModel(provider, model)) {
    return {
      valid: false,
      error: `Unknown model "${model}" for provider "${provider}" — expected one of: ${AI_MODELS[provider].map((m) => m.id).join(', ')}`,
    };
  }
  return { valid: true };
}

export function defaultModelFor(provider) {
  if (provider === 'openai') return process.env.OPENAI_MODEL || DEFAULT_AI_MODEL;
  return process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';
}

let anthropic;
let openai;

function getAnthropicClient() {
  if (!anthropic) {
    anthropic = new Anthropic({
      apiKey: process.env.ANTHROPIC_API_KEY,
    });
  }
  return anthropic;
}

function getOpenAIClient() {
  if (!openai) {
    openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
    });
  }
  return openai;
}
// Hard ceiling on one generateText() call, INCLUDING the SDK's own automatic
// retries: a connection error or a hung stream fails the call after this,
// instead of the SDK default (10 minutes per attempt, retried) that let one
// page run for hours. PSEO_AI_CALL_TIMEOUT_MS overrides it.
export const AI_CALL_TIMEOUT_MS = Number(process.env.PSEO_AI_CALL_TIMEOUT_MS) || 3 * 60 * 1000;

function failureMessage(err, signal, timeoutMs) {
  return signal?.aborted ? `timed out after ${Math.round(timeoutMs / 1000)}s (including retries)` : err.message;
}

async function streamClaude(client, model, prompt, maxTokens, signal, timeoutMs) {
  let fullText = '';
  try {
    const stream = await client.messages.stream(
      {
        model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
      },
      { signal }
    );
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        fullText += event.delta.text;
      }
    }
  } catch (err) {
    // Clear, provider-labeled error — never a cross-provider fallback. A
    // caller's own catch block (every PSEO stage already has one) sees a
    // message like "Claude request failed: insufficient credits" instead of
    // a bare SDK error, with no ambiguity about which provider actually ran.
    throw new Error(`Claude request failed: ${failureMessage(err, signal, timeoutMs)}`);
  }
  return fullText;
}

async function streamOpenAI(client, model, prompt, maxTokens, signal, timeoutMs, { stage, reasoningEffort, cacheKey, serviceTier } = {}) {
  let fullText = '';
  let usage = null;
  let billedTier = null;
  try {
    const params = {
      model,
      max_completion_tokens: maxTokens,
      stream: true,
      // The final chunk then carries the call's token usage (no extra cost).
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: prompt }],
    };
    if (reasoningEffort) params.reasoning_effort = reasoningEffort;
    // Routes calls that share a prompt prefix (every writing call of one
    // page) to the same cache, so the repeated part is billed at the cached rate.
    if (cacheKey) params.prompt_cache_key = cacheKey;
    if (serviceTier) params.service_tier = serviceTier;
    const stream = await client.chat.completions.create(params, { signal });
    for await (const chunk of stream) {
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) fullText += delta;
      if (chunk.usage) usage = chunk.usage;
      if (chunk.service_tier) billedTier = chunk.service_tier;
    }
  } catch (err) {
    throw tierAwareError(err, signal, timeoutMs);
  }
  recordUsage({ stage: stage || 'unspecified', model, usage, serviceTier: billedTier || serviceTier });
  return fullText;
}

// Keeps the HTTP status on the wrapped error so a Flex "resource
// unavailable" (429) can be told apart from a real failure.
function tierAwareError(err, signal, timeoutMs) {
  const wrapped = new Error(`OpenAI request failed: ${failureMessage(err, signal, timeoutMs)}`);
  wrapped.status = err?.status;
  return wrapped;
}

// Responses API path, used only when a caller marks reusable prompt parts
// (`cacheParts`). GPT-5.6+ caches only at breakpoints: Chat Completions puts
// its one automatic breakpoint at the END of the user message, so every
// call paid to write its whole prompt and no later call (with a different
// tail) could ever read it back. Here the prompt is sent as the same text,
// split into content parts, with an explicit breakpoint after each reusable
// part (max 3) and implicit breakpoints off, so only the shared prefix is
// written once and every later call of the page reads it at the cached rate.
async function streamOpenAIResponses(client, model, cacheParts, maxTokens, signal, timeoutMs, { stage, reasoningEffort, cacheKey, serviceTier } = {}) {
  let fullText = '';
  let usage = null;
  let billedTier = null;
  try {
    const breakpoints = cacheParts.length - 1;
    const content = cacheParts.map((text, i) => ({
      type: 'input_text',
      text,
      ...(i < breakpoints && i < 3 ? { prompt_cache_breakpoint: { mode: 'explicit' } } : {}),
    }));
    const params = {
      model,
      max_output_tokens: maxTokens,
      stream: true,
      store: false,
      input: [{ role: 'user', content }],
      prompt_cache_options: { mode: 'explicit' },
    };
    if (reasoningEffort) params.reasoning = { effort: reasoningEffort };
    if (cacheKey) params.prompt_cache_key = cacheKey;
    if (serviceTier) params.service_tier = serviceTier;
    const stream = await client.responses.create(params, { signal });
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta' && event.delta) fullText += event.delta;
      else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        usage = event.response?.usage || usage;
        billedTier = event.response?.service_tier || billedTier;
      }
      else if (event.type === 'response.failed') throw new Error(event.response?.error?.message || 'response failed');
      else if (event.type === 'error') throw new Error(event.message || 'stream error');
    }
  } catch (err) {
    throw tierAwareError(err, signal, timeoutMs);
  }
  recordUsage({ stage: stage || 'unspecified', model, usage, serviceTier: billedTier || serviceTier });
  return fullText;
}

// ---- Flex processing (cost control, opt-in) ----
// PSEO_SERVICE_TIER=flex sends page-generation calls (the tiered stages
// below) at OpenAI's Flex rate, half the standard price, in exchange for
// slower answers. When Flex has no capacity (HTTP 429), the same call is
// sent again at the standard tier, so a page never fails because of Flex.
// Interactive stages (keyword planning, input analysis) are never sent at Flex.
export function resolveServiceTier(stage, env = process.env) {
  return env.PSEO_SERVICE_TIER === 'flex' && stageTier(stage) ? 'flex' : null;
}

// ---- Per-stage model and reasoning routing (cost control) ----
// Lets cheap, low-stakes stages run on a cheaper model, and short writing
// calls use less hidden reasoning, without touching any project's saved
// model. Every setting is opt-in through env vars and applies to OpenAI
// only; unset (the default) means every stage uses the project's model and
// the model's default reasoning, exactly as before.
//   PSEO_MODEL_LIGHT / PSEO_MODEL_WRITING / PSEO_MODEL_PLANNING   e.g. gpt-6-luna / gpt-6.1-terra / gpt-6.1-terra
//   PSEO_REASONING_LIGHT / PSEO_REASONING_WRITING / PSEO_REASONING_PLANNING   none | low | medium | high
export const STAGE_TIERS = {
  light: ['knowledge-extraction', 'image-planning', 'interactive-cta'],
  writing: [
    'content-writing',
    'faq-generation',
    'conclusion-generation',
    'answer-first-generation',
    'section-regeneration',
    'faq-regeneration',
    'answer-first-regeneration',
    'cta-regeneration',
  ],
  planning: ['page-planning'],
};

const REASONING_VALUES = ['none', 'low', 'medium', 'high'];

export function stageTier(stage) {
  for (const [tier, stages] of Object.entries(STAGE_TIERS)) if (stages.includes(stage)) return tier;
  return null;
}

// Returns { model, reasoningEffort } for one OpenAI call. A configured value
// that isn't valid is ignored with a warning, never sent to the API.
export function resolveStageRouting(stage, model, env = process.env) {
  const tier = stageTier(stage);
  if (!tier) return { model, reasoningEffort: null };
  const key = tier.toUpperCase();
  let routedModel = model;
  const override = env[`PSEO_MODEL_${key}`];
  if (override) {
    if (isValidModel('openai', override)) routedModel = override;
    else console.warn(`${LOG} PSEO_MODEL_${key}="${override}" is not a known OpenAI model — ignored`);
  }
  let reasoningEffort = env[`PSEO_REASONING_${key}`] || null;
  if (reasoningEffort && !REASONING_VALUES.includes(reasoningEffort)) {
    console.warn(`${LOG} PSEO_REASONING_${key}="${reasoningEffort}" is not one of ${REASONING_VALUES.join('/')} — ignored`);
    reasoningEffort = null;
  }
  return { model: routedModel, reasoningEffort };
}

// generateText({ prompt, maxTokens, provider, model, stage, anthropicClient,
// openaiClient }) — the one function every PSEO stage calls for raw LLM text.
//
// - `provider`/`model`: normally a project's persisted ai_provider/ai_model,
//   passed down by the calling stage's own aiConfig param. Omit either (or
//   both) to fall back to AI_PROVIDER/OPENAI_MODEL/ANTHROPIC_MODEL env vars,
//   then to SERVER_DEFAULT_PROVIDER('openai') — existing/backwards-compatible
//   behavior for any caller that doesn't pass an explicit selection.
// - `stage`: a short label (e.g. 'keyword-planning', 'content-writing') for
//   the structured log line below — never required, defaults to
//   'unspecified' so existing/test callers don't need to pass it.
// - `anthropicClient`/`openaiClient`: DI seams for tests only — every real
//   call site omits them and gets the real, centrally-instantiated clients.
//
// Never silently switches providers: if the resolved provider's call fails,
// this throws that provider's own clearly-labeled error and returns — it
// never tries the other provider as a fallback.
export async function generateText({
  prompt,
  maxTokens,
  provider,
  model,
  stage,
  anthropicClient,
  openaiClient,
  timeoutMs = AI_CALL_TIMEOUT_MS,
  cacheKey,
  cacheParts,
}) {
  const resolvedProvider = provider || (process.env.AI_PROVIDER === 'claude' ? 'claude' : SERVER_DEFAULT_PROVIDER);

  if (provider) {
    // An explicit provider was passed (a real project's saved aiConfig, not
    // just an env fallback) — validate it before ever touching the network,
    // same "don't scatter model validation, and never let a bad value reach
    // the SDK" principle the route layer also applies at save time.
    const { valid, error } = validateProviderModel(provider, model);
    if (!valid) throw new Error(error);
  }

  const baseModel = model || defaultModelFor(resolvedProvider);
  const stageLabel = stage || 'unspecified';
  const routing = resolvedProvider === 'openai' ? resolveStageRouting(stageLabel, baseModel) : { model: baseModel, reasoningEffort: null };
  const resolvedModel = routing.model;

  console.log(
    `${LOG} stage=${stageLabel} provider=${resolvedProvider} model=${resolvedModel}${resolvedModel !== baseModel ? ` (routed from ${baseModel})` : ''}` +
      `${routing.reasoningEffort ? ` reasoning=${routing.reasoningEffort}` : ''} maxTokens=${maxTokens ?? 'n/a'}`
  );

  const signal = AbortSignal.timeout(timeoutMs);
  if (resolvedProvider === 'openai') {
    const serviceTier = resolveServiceTier(stageLabel);
    if (serviceTier) {
      try {
        return await callOpenAI({ openaiClient, resolvedModel, prompt, cacheParts, maxTokens, signal, timeoutMs, stageLabel, routing, cacheKey, serviceTier });
      } catch (err) {
        if (signal.aborted || err.status !== 429) throw err;
        console.warn(`${LOG} stage=${stageLabel} Flex capacity unavailable (429) — retrying at the standard tier`);
      }
    }
    return callOpenAI({ openaiClient, resolvedModel, prompt, cacheParts, maxTokens, signal, timeoutMs, stageLabel, routing, cacheKey, serviceTier: null });
  }
  return streamClaude(anthropicClient || getAnthropicClient(), resolvedModel, prompt, maxTokens, signal, timeoutMs);
}

async function callOpenAI({ openaiClient, resolvedModel, prompt, cacheParts, maxTokens, signal, timeoutMs, stageLabel, routing, cacheKey, serviceTier }) {
  const client = openaiClient || getOpenAIClient();
  const options = { stage: stageLabel, reasoningEffort: routing.reasoningEffort, cacheKey, serviceTier };
  // `cacheParts`: the prompt split into pieces whose concatenation is the
  // prompt itself; anything else (a mismatch, one piece) uses the normal path.
  if (Array.isArray(cacheParts) && cacheParts.length > 1 && cacheParts.join('') === prompt) {
    try {
      return await streamOpenAIResponses(client, resolvedModel, cacheParts, maxTokens, signal, timeoutMs, options);
    } catch (err) {
      // Safety net: if the cached path is ever rejected (e.g. a parameter a
      // model doesn't accept), the page still gets written the old way. A
      // timeout is not retried (it used the call's budget), and a Flex 429
      // goes back to generateText(), which retries at the standard tier.
      if (signal.aborted || (serviceTier && err.status === 429)) throw err;
      console.warn(`${LOG} stage=${stageLabel} cached (Responses API) call failed — falling back to Chat Completions: ${err.message}`);
    }
  }
  return streamOpenAI(client, resolvedModel, prompt, maxTokens, signal, timeoutMs, options);
}
