import { searchStats, buildBlockedDomains } from '../lib/statsSearch.js';
import { verifyStats } from '../lib/statsVerify.js';

// Stats research wired into page generation (getContentForEntry(),
// publishEntry.js). OFF unless PSEO_STATS_ENABLED=true, and only for
// projects on the OpenAI provider (team decision: GPT only).
//
//   null  -> feature off / not applicable: content.stats is not set at all,
//            so the page is generated and validated exactly as before
//   []    -> feature on but nothing usable (or any error): the writer is told
//            to write without numbers, and validation is strict
//   [..]  -> verified stats, ids s1..sN

export function statsEnabled() {
  return process.env.PSEO_STATS_ENABLED === 'true';
}

// publishEntry()'s quality retry: attempt 1 researches (undefined); every
// later attempt reuses attempt 1's stats, or null if it had none — so a
// rewrite never triggers a second web search.
export function statsToReuse(attemptNum, previousContent) {
  return attemptNum > 1 ? previousContent?.stats ?? null : undefined;
}

// getContentForEntry(): reuse what the caller passed, otherwise research.
export function statsStep({ reuseStats, collect }) {
  return reuseStats !== undefined ? Promise.resolve(reuseStats) : collect();
}

function resolveProvider(aiConfig) {
  return aiConfig?.provider || (process.env.AI_PROVIDER === 'openai' ? 'openai' : 'claude');
}

export async function collectPageStats({ project, entry, aiConfig, competitorInsights, logTag = '[pseo:stats]', deps = {} }) {
  if (!statsEnabled()) return null;
  if (resolveProvider(aiConfig) !== 'openai') {
    console.log(`${logTag} stats skipped — project provider is not openai`);
    return null;
  }
  const search = deps.searchStats || searchStats;
  const verify = deps.verifyStats || verifyStats;
  try {
    const blockedDomains = buildBlockedDomains({ keyword: entry?.keyword, project, serpResults: competitorInsights });
    const { stats: found } = await search({ keyword: entry?.keyword, topic: entry?.topic, provider: 'openai', model: aiConfig?.model || undefined, blockedDomains });
    const { stats } = await verify({ stats: found, keyword: entry?.keyword });
    console.log(`${logTag} stats — found=${found.length} verified=${stats.length}`);
    return stats;
  } catch (err) {
    console.error(`${logTag} stats research failed — continuing without stats:`, err?.message || err);
    return [];
  }
}
