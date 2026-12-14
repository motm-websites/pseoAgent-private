import OpenAI from 'openai';
import { recordUsage } from './aiUsage.js';
import { defaultModelFor, validateProviderModel } from './aiProvider.js';
import { parseReferenceUrl, extractDomain, classifySource, COMPETITOR_BLOCKLIST } from '../pseo/sourceClassifier.js';
import { hasNonLatinScript, toInternationalNumbers } from './englishText.js';

// PIB serves the same release in English (lang=1) and Hindi (lang=2): always
// link — and verify against — the English page.
export function preferEnglishUrl(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)pib\.gov\.in$/i.test(u.hostname) && u.searchParams.has('lang') && u.searchParams.get('lang') !== '1') {
      u.searchParams.set('lang', '1');
      return u.toString();
    }
  } catch {
    // not a URL: leave it as it is
  }
  return url;
}

// Stats research, step 1: one OpenAI Responses API call with the web_search
// tool that returns 3-6 real statistics, each tied to a page the search
// actually returned or cited. Not wired into the pipeline yet. OpenAI only
// (team decision) — the web_search tool has an allow-list filter but no
// block-list, so competitor blocking is done here in code.
//
// Code-side guarantees (never trusted to the model):
//   - a stat whose sourceUrl is not a search source or cited URL is dropped
//   - a stat whose domain is in blockedDomains is dropped
//   - a failed web_search_call is an empty result, never an exception
// API errors (network, 4xx/5xx) still throw — the caller decides.

const LOG = '[pseo:stats]';
const MAX_STATS = 6;
const MAX_PER_SOURCE = 2;
// Graphs & charts: data series for charts, found by the same search.
const MAX_SERIES = 2;
const MIN_POINTS = 3;
const MAX_POINTS = 8;

// A stat about one company, plant, project or permit (e.g. a pollution-board
// consent for a single factory) is not industry data. Simple wording check on
// the label + sentence; the prompt asks for the same thing.
const SINGLE_ENTITY_RE = /\b(consent to (operate|establish)|environment(al)? clearance|project proponent|pp obtained|pvt\.?\s*ltd|private limited|ltd\.?|llp|the company'?s?|(its|this|the) (plant|factory|facility|permit|licence|license)|our (company|plant|factory|clients?))\b/i;

export function isSingleEntityStat(stat) {
  return SINGLE_ENTITY_RE.test(`${stat?.label || ''} ${stat?.sentence || ''}`);
}

let openai;
function getClient() {
  if (!openai) openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return openai;
}

// One Responses API request -> the Response. Tests inject a fake instead.
function defaultGenerate(params) {
  return getClient().responses.create(params);
}

// Paywalled / "market research report" sites: their numbers are teasers
// behind a sales page, not citable public data.
export const PAID_DATA_DOMAINS = [
  'statista.com', 'ibisworld.com', 'mordorintelligence.com', 'grandviewresearch.com', 'marketsandmarkets.com',
  'researchandmarkets.com', 'fortunebusinessinsights.com', 'imarcgroup.com', 'alliedmarketresearch.com',
  'precedenceresearch.com', 'expertmarketresearch.com', 'technavio.com', 'kenresearch.com', 'gminsights.com',
];

// Everything a stat must never come from: the static competitor list, the
// client's own site, every page ranking for the keyword that isn't an
// allowlisted neutral source (those are the competitors), and paid data
// sites. `serpResults` is researchCompetitors()'s result or its topOrganic.
export function buildBlockedDomains({ keyword, project, serpResults } = {}) {
  const organic = Array.isArray(serpResults) ? serpResults : serpResults?.topOrganic || [];
  const fromSerp = organic.map((r) => r?.link || r?.url).filter((url) => url && classifySource(url).classification !== 'CITABLE').map(extractDomain);
  const blocked = normalizeDomains([...COMPETITOR_BLOCKLIST, extractDomain(project?.source_url), ...fromSerp, ...PAID_DATA_DOMAINS]);
  console.log(`${LOG} blocklist keyword="${keyword || ''}" total=${blocked.length} fromSerp=${new Set(fromSerp.filter(Boolean)).size} clientSite=${extractDomain(project?.source_url) || 'none'}`);
  return blocked;
}

// Added to the instructions only when the project has "Graphs & charts" on.
const SERIES_RULES = `

Chart data (also required): besides the single statistics, find up to ${MAX_SERIES} data series that can be drawn as a simple chart. A series is the SAME measure, in the SAME unit, given for ${MIN_POINTS} to ${MAX_POINTS} points, all printed on ONE page your search returned (one table or one passage). Two kinds:
- "trend": the measure over time, e.g. a value for each year 2019 to 2024 (points in time order, oldest first)
- "compare": the measure across categories, e.g. the share for each region, sector or company size
Every point's number and its label (the year or category) must be printed on that page. Copy the numbers exactly as written (without the unit). Same source rules as the statistics. Never mix units, never compute, estimate or fill in a missing point. If no such series exists, return an empty "series" list.`;

const SERIES_JSON = `,"series":[{"kind":"trend or compare","title":"...","unit":"...","points":[{"label":"...","value":"..."}],"sourceUrl":"...","sourceTitle":"...","publishedDate":"YYYY-MM-DD or null"}]`;

const SERIES_FIELDS = `
- series "title": what the chart shows, in plain English (at most 10 words)
- series "unit": the unit every point shares, e.g. "%", "million tonnes", "USD billion" ("" for plain counts)
- point "label": the year, period or category exactly as on the page; point "value": its number exactly as written, without the unit`;

function buildInstructions(blocked, { wantSeries = false } = {}) {
  const blockRule = blocked.length
    ? `\n\nHARD RULE: never use, open or cite any page on these domains or their subdomains: ${blocked.join(', ')}. A statistic from one of them is invalid.`
    : '';
  const sinceYear = new Date().getFullYear() - 3;
  return `You are a research assistant finding real, citable statistics for a web page.

What to look for, in order of preference:
1. Statistics directly about the page topic and its buyers. For example, for a B2B lead-generation page: B2B buying behaviour, marketing and sales spend, digital adoption by businesses, lead or sales-cycle figures.
2. Only if you cannot find enough of those: broader market context for the same industry and country (market size, number of businesses, growth).

Allowed sources:
- government and official statistics (ministries, statistics offices, regulators, central banks)
- public data bodies (e.g. World Bank, IMF, OECD, UN agencies, Google public data)
- newspapers and news or business publications
- general informational articles from publishers that do not sell in this industry

Never use companies, agencies, vendors or consultancies that sell products or services in the same industry as the keyword — not their blogs, reports, landing pages or press releases. Never use paid market-research report sites.${blockRule}

Rules:
- Use data published in ${sinceYear} or later wherever possible; use older data only if nothing recent exists.
- Only industry, market or population-level statistics (a whole sector, country, region or group of businesses or people). Never a figure about one company, one plant or factory, one project, or one permit or licence.
- At most 2 statistics from the same page.
- English only: use English-language pages and quote their English text. For Press Information Bureau releases (pib.gov.in) use the English version (lang=1), never the Hindi one.
- Every statistic must be a specific number (percentage, amount, count, growth rate) that appears on a page your search actually returned.
- "sentence" must be the exact sentence from that page that contains the number, copied word for word. Never paraphrase it.
- "sourceUrl" must be the exact URL of the page the sentence came from.
- Never invent or estimate a number. If fewer than 3 statistics meet these rules, return only those (an empty list is acceptable).${wantSeries ? SERIES_RULES : ''}

Reply with ONLY this JSON — no prose, no code fences, no citation markers or links inside the JSON:
{"stats":[{"value":"...","label":"...","sentence":"...","sourceUrl":"...","sourceTitle":"...","publishedDate":"YYYY-MM-DD or null"}]${wantSeries ? SERIES_JSON : ''}}
- "value": the number exactly as written in the sentence (e.g. "38%", "4.5 million", "Rs 1.2 lakh crore")
- "label": what the number measures, in plain English (at most 12 words)${wantSeries ? SERIES_FIELDS : ''}`;
}

function buildInput({ keyword, topic, country, wantSeries = false }) {
  return `Find 3-6 recent, relevant statistics${wantSeries ? ' and up to 2 chartable data series' : ''} about "${keyword}"${country ? ` in ${country}` : ''}.
Topic: ${topic || keyword}
Country/market: ${country || 'not specified'}`;
}

// Bare lowercase hostnames: "https://www.Foo.com/x" -> "foo.com".
export function normalizeDomains(domains) {
  const out = new Set();
  for (const d of Array.isArray(domains) ? domains : []) {
    const host = String(d || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0].replace(/^www\./, '');
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) out.add(host);
  }
  return [...out];
}

function isBlocked(domain, blocked) {
  return blocked.some((b) => domain === b || domain.endsWith(`.${b}`));
}

// Same page regardless of www, trailing slash, #hash or utm_* params
// (OpenAI appends utm_source=openai to the URLs it cites).
function urlKey(url) {
  const parsed = parseReferenceUrl(url);
  if (!parsed) return null;
  const u = new URL(parsed.url);
  return `${parsed.domain}${u.pathname.replace(/\/+$/, '') || '/'}${u.search}`;
}

// Tolerates code fences or stray prose around the JSON object.
function parseResearchJson(text) {
  const cleaned = String(text || '').replace(/```(?:json)?/gi, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

function parseStatsJson(text) {
  const parsed = parseResearchJson(text);
  return Array.isArray(parsed?.stats) ? parsed.stats : null;
}

// "1,234.5" -> 1234.5; anything that isn't one plain number -> null.
export function seriesNumber(value) {
  const cleaned = String(value ?? '').trim().replace(/,(?=\d)/g, '');
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

// The model's proposed series -> { series, dropped }, with the same code-side
// source checks as single stats. Numbers are only checked on the source page
// later (statsVerify.js verifySeries()).
export function filterSeries(proposed, { sourcesByKey, blocked }) {
  const series = [];
  const dropped = [];
  for (const s of Array.isArray(proposed) ? proposed : []) {
    const kind = s?.kind === 'trend' ? 'trend' : s?.kind === 'compare' ? 'compare' : null;
    const title = str(s?.title);
    const unit = str(s?.unit);
    const points = (Array.isArray(s?.points) ? s.points : []).map((p) => ({ label: str(p?.label), value: str(String(p?.value ?? '')) }));
    const parsed = parseReferenceUrl(str(s?.sourceUrl));
    const source = sourcesByKey.get(urlKey(str(s?.sourceUrl)));
    let reason = null;
    if (!kind || !title) reason = 'missing-fields';
    else if (points.length < MIN_POINTS || points.length > MAX_POINTS) reason = 'point-count';
    else if (points.some((p) => !p.label || seriesNumber(p.value) === null)) reason = 'bad-point';
    else if (new Set(points.map((p) => p.label.toLowerCase())).size !== points.length) reason = 'duplicate-label';
    else if (unit === '%' && points.some((p) => seriesNumber(p.value) < 0 || seriesNumber(p.value) > 100)) reason = 'percent-out-of-range';
    else if (!parsed) reason = 'invalid-url';
    else if (isBlocked(parsed.domain, blocked)) reason = 'blocked-domain';
    else if (!source) reason = 'url-not-in-search-results';
    else if (hasNonLatinScript(`${title} ${points.map((p) => p.label).join(' ')}`)) reason = 'non-english';
    if (reason) {
      dropped.push({ sourceUrl: str(s?.sourceUrl), value: title || '?', reason });
      continue;
    }
    if (series.length >= MAX_SERIES) break;
    const date = str(s?.publishedDate);
    series.push({
      kind,
      title: toInternationalNumbers(title),
      unit,
      points,
      sourceUrl: preferEnglishUrl(source.url),
      sourceTitle: str(s?.sourceTitle) || source.title || null,
      publishedDate: date && date !== 'null' ? date : null,
    });
  }
  return { series, dropped };
}

const str = (v) => (typeof v === 'string' ? v.trim() : '');

export async function searchStats({ keyword, topic, country, provider, model, blockedDomains, maxUses = 3, wantSeries = false, generateImpl } = {}) {
  if (provider && provider !== 'openai') {
    console.log(`${LOG} skipped — provider=${provider} is not supported (OpenAI only)`);
    return { stats: [], series: [], sources: [], skipped: 'only-openai-supported' };
  }
  if (!str(keyword)) throw new Error('searchStats: keyword is required');
  if (model) {
    const { valid, error } = validateProviderModel('openai', model);
    if (!valid) throw new Error(error);
  }

  const resolvedModel = model || defaultModelFor('openai');
  const blocked = normalizeDomains(blockedDomains);
  const generate = generateImpl || defaultGenerate;

  const response = await generate({
    model: resolvedModel,
    instructions: buildInstructions(blocked, { wantSeries }),
    input: buildInput({ keyword: str(keyword), topic: str(topic), country: str(country), wantSeries }),
    tools: [{ type: 'web_search' }],
    max_tool_calls: maxUses,
    include: ['web_search_call.action.sources'],
  });

  const searchSources = [];
  const searchErrors = [];
  const citations = [];
  let searches = 0;
  let text = '';
  for (const item of response.output || []) {
    if (item.type === 'web_search_call') {
      if (item.status === 'failed') searchErrors.push(item.action?.type || 'search');
      if (item.action?.type === 'search') {
        searches++;
        for (const s of item.action.sources || []) if (s?.url) searchSources.push(s.url);
      } else if (item.action?.type === 'open_page' && item.action.url) {
        searchSources.push(item.action.url);
      }
    } else if (item.type === 'message') {
      for (const part of item.content || []) {
        if (part.type !== 'output_text') continue;
        text += part.text;
        for (const a of part.annotations || []) {
          if (a.type === 'url_citation' && a.url) citations.push({ url: a.url, title: a.title || null });
        }
      }
    }
  }

  // Every URL the search returned or the answer cited, keyed for matching.
  const sourcesByKey = new Map();
  for (const url of [...searchSources, ...citations.map((c) => c.url)]) {
    const key = urlKey(url);
    if (key && !sourcesByKey.has(key)) sourcesByKey.set(key, { url: parseReferenceUrl(url).url, title: null });
  }
  for (const c of citations) {
    const s = sourcesByKey.get(urlKey(c.url));
    if (s && !s.title) s.title = c.title;
  }
  const sources = [...sourcesByKey.values()];

  const proposed = parseStatsJson(text);
  const stats = [];
  const dropped = [];
  const perSource = new Map();
  for (const s of proposed || []) {
    const candidate = { value: str(s?.value), label: str(s?.label), sentence: str(s?.sentence), sourceUrl: str(s?.sourceUrl) };
    const parsed = parseReferenceUrl(candidate.sourceUrl);
    const source = sourcesByKey.get(urlKey(candidate.sourceUrl));
    let reason = null;
    if (!candidate.value || !candidate.label || !candidate.sentence) reason = 'missing-fields';
    else if (!parsed) reason = 'invalid-url';
    else if (isBlocked(parsed.domain, blocked)) reason = 'blocked-domain';
    else if (!source) reason = 'url-not-in-search-results';
    else if (isSingleEntityStat(candidate)) reason = 'single-entity';
    else if (hasNonLatinScript(`${candidate.label} ${candidate.sentence}`)) reason = 'non-english';
    else if ((perSource.get(source.url) || 0) >= MAX_PER_SOURCE) reason = 'max-per-source';
    if (reason) {
      dropped.push({ sourceUrl: candidate.sourceUrl, value: candidate.value, reason });
      continue;
    }
    if (stats.length >= MAX_STATS) break;
    perSource.set(source.url, (perSource.get(source.url) || 0) + 1);
    const date = str(s?.publishedDate);
    // `value` and `sentence` stay exactly as on the source page (verification
    // matches them there); `displayValue` and the label use international
    // numbers (6.5 crore -> 65 million) for the page itself.
    stats.push({
      id: `s${stats.length + 1}`,
      value: candidate.value,
      displayValue: toInternationalNumbers(candidate.value),
      label: toInternationalNumbers(candidate.label),
      sentence: candidate.sentence,
      sourceUrl: preferEnglishUrl(source.url),
      sourceTitle: str(s?.sourceTitle) || source.title || null,
      publishedDate: date && date !== 'null' ? date : null,
    });
  }

  const seriesResult = wantSeries ? filterSeries(parseResearchJson(text)?.series, { sourcesByKey, blocked }) : { series: [], dropped: [] };
  dropped.push(...seriesResult.dropped);

  const usage = { inputTokens: response.usage?.input_tokens || 0, outputTokens: response.usage?.output_tokens || 0, searches };
  recordUsage({ stage: 'stats-research', model: resolvedModel, usage: response.usage, webSearches: searches });
  console.log(
    `${LOG} keyword="${str(keyword)}" model=${resolvedModel} searches=${searches}/${maxUses} sources=${sources.length} citations=${citations.length} ` +
      `searchErrors=${searchErrors.length} proposed=${proposed ? proposed.length : 'unparseable'} kept=${stats.length}${wantSeries ? ` series=${seriesResult.series.length}` : ''} dropped=${dropped.length} ` +
      `status=${response.status || 'n/a'} inputTokens=${usage.inputTokens} outputTokens=${usage.outputTokens}`
  );
  for (const d of dropped) console.log(`${LOG} dropped (${d.reason}): ${d.value || '?'} — ${d.sourceUrl || 'no url'}`);

  return { stats, series: seriesResult.series, sources, raw: { text, citations, searchErrors, dropped, status: response.status || null, usage, blockedDomains: blocked } };
}
