import { searchStats, buildBlockedDomains } from '../lib/statsSearch.js';
import { toInternationalNumbers } from '../lib/englishText.js';
import { verifyStats, verifySeries } from '../lib/statsVerify.js';
import { statsResearchRequested, graphsRequested, statsCapability } from './contentPreferences.js';

// Stats research wired into page generation (getContentForEntry(),
// publishEntry.js). Runs only when ALL of: PSEO_STATS_ENABLED=true (server
// master switch), the project's "Data-backed statistics & charts" or
// "Graphs & charts" option is on, and the project uses the OpenAI provider
// (team decision: GPT only).
//
//   null  -> feature off / not applicable: content.stats is not set at all,
//            so the page is generated and validated exactly as before
//   []    -> feature on but nothing usable (or any error): the writer is told
//            to write without numbers, and validation is strict
//   [..]  -> verified stats, ids s1..sN
//
// With "Graphs & charts" on, the same search also looks for data series
// (a measure over years, or across categories). Each verified series is
// added to the list as one more stat (ids continue after the single stats)
// carrying a `series` field: { kind, unit, points: [{ label, value }] }.
// Its value is the series' last point, so the writer can cite it like any
// other stat, and statCharts.js draws the whole series where it is cited.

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

export async function collectPageStats({ project, entry, aiConfig, competitorInsights, logTag = '[pseo:stats]', deps = {} }) {
  if (!statsEnabled()) return null;
  // Same gate as credits and the preferences page (contentPreferences.js):
  // the project's "Data-backed statistics & charts" option + OpenAI.
  const gateProject = { ...project, ai_provider: aiConfig?.provider || project?.ai_provider };
  if (!statsResearchRequested(gateProject)) {
    const reason = statsCapability(gateProject).reason || 'project preference is off';
    console.log(`${logTag} stats skipped — ${reason}`);
    return null;
  }
  const search = deps.searchStats || searchStats;
  const verify = deps.verifyStats || verifyStats;
  const checkSeries = deps.verifySeries || verifySeries;
  const wantSeries = graphsRequested(gateProject);
  try {
    const blockedDomains = buildBlockedDomains({ keyword: entry?.keyword, project, serpResults: competitorInsights });
    const { stats: found, series: foundSeries = [] } = await search({ keyword: entry?.keyword, topic: entry?.topic, provider: 'openai', model: aiConfig?.model || undefined, blockedDomains, wantSeries });
    const { stats } = await verify({ stats: found, keyword: entry?.keyword });
    const { series } = wantSeries && foundSeries.length ? await checkSeries({ series: foundSeries, keyword: entry?.keyword }) : { series: [] };
    console.log(`${logTag} stats — found=${found.length} verified=${stats.length}${wantSeries ? ` series found=${foundSeries.length} verified=${series.length}` : ''}`);
    return [...stats, ...series.map((s, i) => seriesStat(s, stats.length + i + 1))];
  } catch (err) {
    console.error(`${logTag} stats research failed — continuing without stats:`, err?.message || err);
    return [];
  }
}

function withUnit(value, unit) {
  if (!unit) return String(value);
  return unit === '%' ? `${value}%` : `${value} ${unit}`;
}

// A verified data series as one stat (see the header): the latest / last
// point is its headline value.
export function seriesStat(series, n) {
  const points = series.points.map((p) => ({ label: p.label, value: p.value }));
  const last = points[points.length - 1];
  const value = withUnit(last.value, series.unit);
  return {
    id: `s${n}`,
    value,
    displayValue: toInternationalNumbers(value),
    label: `${series.title} (${last.label})`,
    sentence: points.map((p) => `${p.label}: ${withUnit(p.value, series.unit)}`).join('; '),
    sourceUrl: series.sourceUrl,
    sourceTitle: series.sourceTitle || null,
    publishedDate: series.publishedDate || null,
    series: { kind: series.kind, title: series.title, unit: series.unit, points },
  };
}
