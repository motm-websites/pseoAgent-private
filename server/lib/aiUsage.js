import { AsyncLocalStorage } from 'node:async_hooks';

// ============================================================================
// AI usage and cost tracking. Every OpenAI call reports its token usage here
// (aiProvider.js for chat completions, statsSearch.js for the Responses API
// web search), so the server log shows what each stage of each page really
// costs, instead of an estimate:
//
//   [pseo-ai] usage stage=content-writing model=gpt-6.1-terra in=2510 cached=2048 cacheWrite=0 out=412 reasoning=96 usd=0.002678 inr=0.24
//   [pseo-ai] page cost entryId=... calls=15 in=... out=... usd=... inr=...
//
// Purely observational: nothing here changes a prompt, a model or a result.
// Prices are USD per 1M tokens (OpenAI's pricing page, Dec 2026). A model not
// in the table still logs its tokens, with cost "unknown".
// ============================================================================

const LOG = '[pseo-ai]';

export const MODEL_PRICES_USD_PER_1M = {
  'gpt-6.2-sol': { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 },
  'gpt-6.1-terra': { input: 1, cached: 0.05, cacheWrite: 1.25, output: 5 },
  'gpt-6-luna': { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 },
  'gpt-5.6-sol': { input: 5, cached: 0.5, cacheWrite: 6.25, output: 30 },
  'gpt-5.6-terra': { input: 2, cached: 0.2, cacheWrite: 2.5, output: 12 },
  'gpt-5.6-luna': { input: 0.2, cached: 0.02, cacheWrite: 0.25, output: 1.2 },
};

// Web search tool calls (Responses API): $10 per 1,000 calls.
export const WEB_SEARCH_USD_PER_CALL = 0.01;

export function usdToInrRate() {
  return Number(process.env.PSEO_USD_INR_RATE) || 89;
}

// Normalizes either API's usage object into one shape.
// Chat Completions: prompt_tokens / completion_tokens / prompt_tokens_details / completion_tokens_details.
// Responses: input_tokens / output_tokens / input_tokens_details / output_tokens_details.
export function normalizeUsage(usage) {
  if (!usage) return null;
  const inDetails = usage.prompt_tokens_details || usage.input_tokens_details || {};
  const outDetails = usage.completion_tokens_details || usage.output_tokens_details || {};
  return {
    inputTokens: usage.prompt_tokens ?? usage.input_tokens ?? 0,
    cachedTokens: inDetails.cached_tokens || 0,
    cacheWriteTokens: inDetails.cache_write_tokens || 0,
    outputTokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
    reasoningTokens: outDetails.reasoning_tokens || 0,
  };
}

// Input tokens include the cached and cache-written ones, and output tokens
// include reasoning tokens, so each token is priced exactly once.
// Flex (and Batch) tokens bill at half the standard rate.
const TIER_MULTIPLIER = { flex: 0.5, batch: 0.5 };

export function costUsd(model, u, { webSearches = 0, serviceTier = null } = {}) {
  const price = MODEL_PRICES_USD_PER_1M[model];
  if (!price || !u) return null;
  const uncached = Math.max(u.inputTokens - u.cachedTokens - u.cacheWriteTokens, 0);
  const tokens =
    uncached * price.input + u.cachedTokens * price.cached + u.cacheWriteTokens * price.cacheWrite + u.outputTokens * price.output;
  return (tokens / 1e6) * (TIER_MULTIPLIER[serviceTier] || 1) + webSearches * WEB_SEARCH_USD_PER_CALL;
}

const pageScope = new AsyncLocalStorage();

// Runs `fn` with a per-page usage tally; every AI call inside it (however
// deep) adds to the tally, and one summary line is logged when it ends,
// success or failure.
export async function withPageUsage(label, fn) {
  const tally = { calls: 0, inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, webSearches: 0, usd: 0, unpriced: 0, byStage: {} };
  try {
    return await pageScope.run(tally, fn);
  } finally {
    if (tally.calls) {
      const stages = Object.entries(tally.byStage)
        .map(([stage, s]) => `${stage}:${s.calls}x/${formatInr(s.usd)}`)
        .join(' ');
      console.log(
        `${LOG} page cost ${label} calls=${tally.calls} in=${tally.inputTokens} cached=${tally.cachedTokens} cacheWrite=${tally.cacheWriteTokens} ` +
          `out=${tally.outputTokens} reasoning=${tally.reasoningTokens} webSearches=${tally.webSearches} usd=${tally.usd.toFixed(4)} inr=${formatInr(tally.usd)}` +
          `${tally.unpriced ? ` (+${tally.unpriced} call(s) on an unpriced model)` : ''} stages=[${stages}]`
      );
    }
  }
}

export function currentPageUsage() {
  return pageScope.getStore() || null;
}

function formatInr(usd) {
  return (usd * usdToInrRate()).toFixed(2);
}

// Logs one call and adds it to the current page tally, if any. Never throws:
// a logging problem must never fail a page.
export function recordUsage({ stage, model, usage, webSearches = 0, serviceTier = null }) {
  try {
    const u = normalizeUsage(usage);
    if (!u) {
      console.log(`${LOG} usage stage=${stage} model=${model} unavailable (no usage in response)`);
      return null;
    }
    const usd = costUsd(model, u, { webSearches, serviceTier });
    console.log(
      `${LOG} usage stage=${stage} model=${model} in=${u.inputTokens} cached=${u.cachedTokens} cacheWrite=${u.cacheWriteTokens} ` +
        `out=${u.outputTokens} reasoning=${u.reasoningTokens}${webSearches ? ` webSearches=${webSearches}` : ''}${serviceTier && serviceTier !== 'default' ? ` tier=${serviceTier}` : ''} ` +
        `usd=${usd === null ? 'unknown' : usd.toFixed(6)} inr=${usd === null ? 'unknown' : formatInr(usd)}`
    );
    const tally = currentPageUsage();
    if (tally) {
      tally.calls++;
      tally.inputTokens += u.inputTokens;
      tally.cachedTokens += u.cachedTokens;
      tally.cacheWriteTokens += u.cacheWriteTokens;
      tally.outputTokens += u.outputTokens;
      tally.reasoningTokens += u.reasoningTokens;
      tally.webSearches += webSearches;
      if (usd === null) tally.unpriced++;
      else tally.usd += usd;
      const s = (tally.byStage[stage] ||= { calls: 0, usd: 0 });
      s.calls++;
      s.usd += usd || 0;
    }
    return { ...u, usd };
  } catch (err) {
    console.error(`${LOG} usage logging failed (ignored):`, err?.message || err);
    return null;
  }
}
