import { generateText } from '../lib/aiProvider.js';
import { linkablePages } from './relatedPages.js';
import { exactKeywordOf, exactKeywordPromptBlock, applyExactKeyword } from './exactKeyword.js';
import { pageContentType, pageRulesBlock } from './contentTypes.js';

const LOG = '[pseo:page-planner]';

// Mirrors contentWriter.js's own DEFAULT_RANGE exactly (1000-1200) — kept as
// a small, independent local default here rather than importing it, since
// contentWriter.js doesn't export it and this file only needs it for the
// prompt's OWN descriptive text (informational, not enforced — the real
// per-section budget enforcement lives entirely in contentWriter.js). Same
// small-duplicated-constant convention already used elsewhere in this
// codebase (e.g. escapeRegExp()/humanizeWords() duplicated between
// publishPage.js and renderPage.js) rather than a cross-import for two
// numbers. Used only when no explicit wordCountTarget was resolved for this
// entry (word-count-selector feature, wordCountTarget.js) — every existing
// entry with no stored target keeps seeing exactly this same 1,000-1,200
// text it always has.
const DEFAULT_WORD_RANGE = { min: 1000, max: 1200 };

function formatExistingPages(existingPages) {
  if (!Array.isArray(existingPages) || !existingPages.length) {
    return 'None found — treat "/" (homepage) as the only guaranteed internal link target.';
  }
  return existingPages.map((p) => `- ${p.path} — "${p.title}"${p.kind === 'article' ? ' (an article already published on this site; link to it where the topic genuinely overlaps)' : ''}`).join('\n');
}

// Resource-Based CTA feature, Phase 2. `resourceMap` is the project's
// ALREADY-crawled, ALREADY-stored resource list (lpb_projects.resource_map,
// Phase 1) — this function only formats it for the prompt, it never crawls
// or invents anything. Empty/missing degrades to a plain "none available"
// line, same convention as formatExistingPages()/formatCompetitorInsights()
// above, so a project with no resource page behaves exactly as it did
// before this feature existed.
export function formatAvailableResources(resourceMap) {
  if (!Array.isArray(resourceMap) || !resourceMap.length) {
    return 'None available — do not include a resourceCta for this page.';
  }
  return resourceMap
    .map((r) => `- "${r?.title || 'Untitled'}" — ${r?.url || 'no url'}${r?.topic ? ` (topic: ${r.topic})` : ''}${r?.description ? ` — ${r.description}` : ''}`)
    .join('\n');
}

function formatCompetitorInsights(competitorInsights) {
  if (!competitorInsights) {
    return 'No competitor research available for this keyword.';
  }
  const organic = Array.isArray(competitorInsights.topOrganic) ? competitorInsights.topOrganic : [];
  const paa = Array.isArray(competitorInsights.peopleAlsoAsk) ? competitorInsights.peopleAlsoAsk : [];
  const featured = competitorInsights.featuredSnippet;

  const organicBlock = organic.length
    ? organic
        .map((r) => `- [${r?.position ?? '?'}] "${r?.title || 'Untitled'}" — ${r?.snippet || 'no snippet'} (${r?.link || 'no link'})`)
        .join('\n')
    : 'No organic results captured.';

  const paaBlock = paa.length
    ? paa.map((q) => `- ${q?.question || 'Untitled question'}${q?.snippet ? ` — ${q.snippet}` : ''}`).join('\n')
    : 'None captured.';

  const featuredBlock = featured
    ? `Type: ${featured.type || 'unknown'}\nTitle: ${featured.title || 'none'}\nAnswer: ${featured.answer || 'none'}`
    : 'No featured snippet currently showing for this keyword.';

  return `Top currently-ranking organic results:\n${organicBlock}\n\nPeople Also Ask questions Google is already showing:\n${paaBlock}\n\nCurrent featured snippet:\n${featuredBlock}`;
}

// Bakes the full PSEO content spec in as explicit, numbered requirements the
// blueprint must satisfy — this is a spec Claude has to be held to, not a
// vague vibe, since a later step writes real page content straight from
// this blueprint's structure with no human review in between.
// Fed back in only on a forced revision (publishEntry.js's hard validation
// gate, CLAUDE.md-era "advisory only" behavior since replaced) — a short
// bullet list of the specific problems the PREVIOUS attempt's validation
// found, so a re-plan actually addresses them instead of re-rolling blindly.
// Empty/absent on a normal first attempt.
function formatRevisionNotesBlock(revisionNotes) {
  if (!Array.isArray(revisionNotes) || !revisionNotes.length) return '';
  return `\n\nIMPORTANT — this page is being RE-PLANNED after a previous attempt failed quality review. Specifically fix these problems this time:\n${revisionNotes.map((n) => `- ${n}`).join('\n')}\n`;
}

// Verified statistics (pageStats.js), researched BEFORE planning so the
// outline decides where each one goes. Absent -> the prompt is unchanged.
function hasStats(stats) {
  return Array.isArray(stats) && stats.length > 0;
}

export function minStatsToPlace(stats) {
  return hasStats(stats) ? Math.min(3, stats.length) : 0;
}

function formatStatsForPlanner(stats) {
  if (!hasStats(stats)) return '';
  const lines = stats.map((s) => `[${String(s.id).toUpperCase()}] ${s.displayValue || s.value} — ${s.label}${s.publishedDate ? ` (${s.publishedDate})` : ''}`);
  return `\n\nVerified statistics for this page (already checked against their sources; the ONLY statistics the page may use):\n${lines.join('\n')}\n`;
}

function statsRequirement(stats) {
  if (!hasStats(stats)) return '';
  return `\n14. Statistics plan: assign the verified statistics above to the outline entries where each one best supports the point, by listing their ids in that entry's "stats" array (for example "stats": ["S2"]). Place at least ${minStatsToPlace(stats)} different statistics across the outline (all of them if they genuinely fit), each id in exactly one entry, never the same id twice. For those entries, "dataOrExample" should point at the assigned statistic instead of asking for other data. Never ask for any other statistic: these are the only numbers the page may use.`;
}

// Keeps only real stat ids, each in the first outline entry that claims it.
export function normalizeOutlineStats(blueprint, stats) {
  if (!blueprint || !Array.isArray(blueprint.outline)) return blueprint;
  const valid = new Set((hasStats(stats) ? stats : []).map((s) => String(s.id).toLowerCase()));
  const placed = new Set();
  for (const entry of blueprint.outline) {
    const ids = Array.isArray(entry?.stats) ? entry.stats : [];
    entry.stats = ids.map((id) => String(id).toLowerCase()).filter((id) => valid.has(id) && !placed.has(id) && placed.add(id));
  }
  return blueprint;
}

// Requirement 1. The visible H1 is set by the renderers from the keyword
// (pageH1(), staticPageRenderer.js), never from metaTitle.
function metaTitleRequirement(entry) {
  const base = `1. Meta title: "metaTitle" is the page's SEO title (the browser tab, search results and the SEO plugin's title, at most 60 characters). It is NOT the visible H1: the system sets the H1 itself from the page's keyword.`;
  if (exactKeywordOf(entry)) return `${base} This page has an EXACT KEYWORD (above): metaTitle must start with it exactly, never a question rewrite of it.`;
  return `${base} For an informational/how-to/question-driven page (page type blog/article/guide, or wherever the primary keyword's real search intent is a question), a natural, grammatically correct QUESTION that represents the primary search intent makes a good metaTitle (for example, in the style of "How Should Manufacturers Identify Growth Gaps in Sales?" — illustrative only, never reuse this exact wording). Do not force a question mark onto a page whose real intent isn't a question (e.g. many comparison/landing pages) — a clear, natural non-question title is correct there.`;
}

function buildPagePlannerPrompt({ entry, companyData, siteProfile, competitorInsights, revisionNotes, resourceMap, wordCountTarget, stats }) {
  const { min: wcMin, max: wcMax } = wordCountTarget || DEFAULT_WORD_RANGE;
  const outlineStatsField = hasStats(stats) ? ', "stats": ["S1", ...]' : '';
  return `You are a senior SEO/content strategist producing a detailed page BLUEPRINT — not the final written content — for one page in a company's programmatic SEO (PSEO) campaign. A later step will write the actual page content directly from this blueprint, so be specific and directive, not vague.
${formatRevisionNotesBlock(revisionNotes)}

Target keyword: ${entry?.keyword || 'Not provided'}${exactKeywordPromptBlock(entry)}
Topic/angle: ${entry?.topic || 'Not provided'}
Page type: ${entry?.page_type || 'Not provided'}
Planner's SEO notes: ${entry?.seo_notes || 'None'}
Planner's GEO notes: ${entry?.geo_notes || 'None'}
Planner's AEO notes: ${entry?.aeo_notes || 'None'}${pageRulesBlock(entry?.content_type)}

Company data:
${companyData || 'None provided'}${formatStatsForPlanner(stats)}

Existing pages on this site (for internal linking — link to these where relevant, plus always consider "/" the homepage):
${formatExistingPages(linkablePages(siteProfile))}

Competitor research for this keyword:
${formatCompetitorInsights(competitorInsights)}

Available resources on this company's own resource page, if any (for the Resource CTA, requirement 13 below — these are the ONLY resources that exist; never invent one, never modify a URL, never use a resource not listed here):
${formatAvailableResources(resourceMap)}

Your task: produce a page blueprint that satisfies ALL of the following requirements:
${metaTitleRequirement(entry)}
2. No standalone opening paragraph: the page goes directly from the H1 into the first H2 section — never a free-standing intro/lead paragraph sitting between them. "answerFirst" is not used as separate rendered content; ignore it for output purposes (kept only for backward compatibility with older readers of this schema).
3. Target total length ${wcMin}-${wcMax} words for the finished page — size the outline's sections (fewer/shorter sections for a smaller target, more/longer ones for a larger target) so a writer following it lands in that range. This is a real constraint the next step will hold to, not a suggestion — do not plan an outline that only makes sense at a substantially different length.
4. Consistent heading structure: the "outline" array contains ONLY the page's H2 sections, with H3s nested under an H2 where a section needs sub-points. Do NOT include an entry for the H1 in "outline" — the system sets the H1 from the page's keyword, handled entirely separately; every outline entry's "level" must be "h2" or "h3", never "h1". Do NOT include an FAQ-shaped entry in "outline" either (e.g. a heading like "Frequently Asked Questions" or "FAQs") — the dedicated "faq" array below (requirement 7) is the ONLY FAQ section this page gets; a second one written into the outline would render as a duplicate FAQ section.
5. Explicitly mark where the page needs a statistic/data point or a real example/case study, via "dataOrExample" on the relevant outline entries — don't leave this implicit or skip it.
6. Identify one primaryKeyword and a short list of secondaryKeywords, and make sure outline entries' keyPoints show where they're used naturally (never keyword-stuffed).
7. Include EXACTLY ONE dedicated FAQ section, via the "faq" array below — this is the ONLY FAQ content this page gets (see requirement 4's ban on an FAQ-shaped outline entry). Use the competitor "People Also Ask" questions above where they genuinely fit this page's topic, plus add your own where there's a real gap in what's already being asked — each with answerGuidance (guidance for the next step to write from, not a full written answer). Do not repeat a question that the outline sections already cover in depth.
8. A strong CTA tied to the company's ACTUAL offer from the company data above — never invent an offer. May reference an additional resource (a guide, checklist, spec sheet, template, or whatever's plausible given the company data) alongside the primary action — but this system has NO direct-download mechanism, so "downloadOffer" must be phrased as something the reader can ASK FOR or REQUEST (e.g. "Ask us for our manufacturing growth-gap checklist"), never as something they can click to download directly. If no such resource is genuinely plausible from the company data, leave downloadOffer null rather than inventing one. Also set "prompt": ONE short question (max 70 characters, ending with "?") that this article's reader would answer "yes" to and that the company's actual offer addresses, e.g. "Looking to generate more qualified B2B leads?". It is used as a button label, so no quotes or emojis.
9. Internal links: point at specific existing pages from the list above where genuinely relevant, plus the homepage — each with real anchor text and a one-line rationale. Never invent a page path that isn't in the list above or "/". Include AT LEAST 4-6 internal links total, spread naturally across different sections of the outline (not clustered in one spot) — but only if at least that many genuinely relevant real pages/paths are available in the list above; if fewer exist, use every genuinely relevant one plus the homepage rather than forcing a count with a weak or repeated match. Every link's anchorText must be genuinely different from every other link's anchorText on this page, even when two links happen to point at the same path — never reuse the exact same anchor text twice.
10. External citations: for every claim in the outline that needs outside support to be credible/citable (this is for GEO — being cited by AI answer engines), note what kind of source would back it (e.g. "industry report", "government statistics", "peer-reviewed study") — a source TYPE, never a fabricated specific URL, publication, or study.
11. A metaDescription of AT MOST 160 characters (never longer — it will be truncated by search engines beyond that) that naturally includes the primary keyword exactly once (never stuffed or repeated) and accurately previews THIS specific page's actual content — never a generic description that could apply to any page on the site (metaTitle's own requirement is requirement 1 above).
12. Use the competitor research above to find gaps or angles the current top-ranking pages are missing, so this page is built to beat them, not just match them — note that reasoning briefly in whichever outline entry's "purpose" it applies to.
13. Resource CTA: compare this page's topic/keyword against the "Available resources" list above. If — and only if — one of those resources is GENUINELY relevant to this specific page's topic (not just loosely related to the company in general), set "resourceCta" to an object naming that exact resource: its "title" and "url" copied EXACTLY as they appear in the list above (never altered, never invented, never a URL not in that list), plus a short "relevanceReason" explaining the match. If no resource in the list is genuinely relevant to this page's topic, or the list says none are available, set "resourceCta" to null — do not force a weak match. This is separate from and in addition to the "cta" (requirement 8) — the Resource CTA is never a substitute for the company's own contact/offer CTA.${statsRequirement(stats)}

Style rule for every text field in this blueprint (answerFirst, metaTitle, metaDescription, cta.headline, cta.body, cta.prompt, resourceCta.relevanceReason, and every outline/faq string): do NOT use em-dashes (—) or en-dashes (–). Use commas, periods, colons, or parentheses instead. Write in a natural, human style.

Never invent facts about the company beyond what's in the company data above.

Output STRICT JSON only — no prose before or after, no markdown code fences. The output must be a single JSON object with exactly this shape:
{
  "pageType": "string",
  "metaTitle": "string",
  "metaDescription": "string",
  "primaryKeyword": "string",
  "secondaryKeywords": ["string", ...],
  "answerFirst": "string or empty — no longer rendered as separate content; leave empty",
  "outline": [
    { "heading": "string", "level": "h2"|"h3", "purpose": "string", "keyPoints": ["string", ...], "dataOrExample": "string or null"${outlineStatsField} }
  ],
  "faq": [
    { "question": "string", "answerGuidance": "string" }
  ],
  "internalLinks": [
    { "toPath": "string", "anchorText": "string", "rationale": "string" }
  ],
  "externalCitations": [
    { "claim": "string", "suggestedSourceType": "string" }
  ],
  "cta": {
    "headline": "string",
    "body": "string",
    "prompt": "string",
    "primaryAction": "string",
    "downloadOffer": "string"
  },
  "resourceCta": { "title": "string", "url": "string", "relevanceReason": "string" } | null
}`;
}

// Strips an accidental ``` or ```json fence Claude sometimes wraps JSON
// output in, despite being told not to — same defensive pattern as
// plannerAgent.js/readSite.js.
function stripCodeFence(text) {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
}

// Unlike readSite.js/competitorResearch.js, this deliberately does NOT
// degrade to a partial/empty result on failure — a malformed blueprint isn't
// something the next step (content writing) can safely work around, so this
// throws a clear error, same convention as plannerAgent.js's parsePlanJson().
function parseBlueprintJson(text) {
  const cleaned = stripCodeFence(text);
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Page planner returned invalid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Page planner did not return a JSON object');
  }
  return parsed;
}

// Turns a plan entry (keyword/topic/page_type + notes), the project's
// company data, the site profile (step 1), and competitor research (step 2)
// into a structured page blueprint — step 3 of the page-generation pipeline
// (CLAUDE.md §14). Does NOT write to Supabase itself, same
// separation-of-concerns convention as generatePlan()/readSiteProfile().
//
// `revisionNotes` (optional array of strings) — see
// formatRevisionNotesBlock() above; only ever passed on a forced re-plan
// after a previous attempt failed validation (publishEntry.js).
// `aiConfig` (optional — { provider, model, generateTextImpl }) is normally a
// project's persisted ai_provider/ai_model, threaded down from
// getContentForEntry() (publishEntry.js) or a direct route call
// (pseoRoutes.js's POST /plan-page). Omitting it falls back to
// aiProvider.js's own env-based default.
// `resourceMap` (optional array, Phase 1's lpb_projects.resource_map) —
// threaded straight through from the project row already in scope wherever
// this is called (getContentForEntry(), publishEntry.js); this function
// never crawls or re-derives it. Omitted/empty behaves exactly as before
// this feature existed — formatAvailableResources() degrades to "none
// available" and the prompt instructs resourceCta to stay null.
// `wordCountTarget` (optional, word-count-selector feature) — an
// already-resolved { min, max, ceiling } object (wordCountTarget.js's
// resolveWordCountTarget(), called once by getContentForEntry()), or
// omitted/null to fall back to this file's own DEFAULT_WORD_RANGE text
// above (only the outline-sizing PROMPT reads `ceiling` at all indirectly
// via min/max; the hard per-section budget enforcement itself lives in
// contentWriter.js, not here).
// `stats` (optional): verified statistics; the outline then assigns them to
// sections via each entry's "stats" ids (see statsRequirement()).
export async function planPage({ entry, companyData, siteProfile, competitorInsights, revisionNotes, aiConfig, resourceMap, wordCountTarget, stats }) {
  console.log(
    `${LOG} starting — keyword="${entry?.keyword}"${revisionNotes?.length ? ` (revision, ${revisionNotes.length} note(s))` : ''}` +
      (wordCountTarget ? ` wordCountTarget=${wordCountTarget.min}-${wordCountTarget.max}` : '')
  );

  const prompt = buildPagePlannerPrompt({ entry, companyData, siteProfile, competitorInsights, revisionNotes, resourceMap, wordCountTarget, stats });

  // Streaming, not a non-streaming call — same confirmed-necessary reason as
  // plannerAgent.js: a non-streaming call hangs once the response is long
  // enough, and this blueprint's outline/FAQ/citations easily qualify.
  // aiProvider.js streams for both providers for exactly this reason.
  const callAi = aiConfig?.generateTextImpl || generateText;
  let fullText = '';
  try {
    console.log(`${LOG} calling AI provider (streaming) — promptLength=${prompt.length}`);
    fullText = await callAi({ prompt, maxTokens: 16000, provider: aiConfig?.provider, model: aiConfig?.model, stage: 'page-planning' });
    console.log(`${LOG} AI provider stream completed — fullText.length=${fullText.length}`);
  } catch (err) {
    console.error(`${LOG} AI provider call failed:`, err);
    throw err;
  }

  const blueprint = parseBlueprintJson(fullText);
  if (hasStats(stats)) {
    normalizeOutlineStats(blueprint, stats);
    const placed = blueprint.outline?.flatMap((e) => e.stats) || [];
    console.log(`${LOG} stats placed in outline: ${placed.length}/${stats.length} (${placed.join(' ') || 'none'}), wanted at least ${minStatsToPlace(stats)}`);
  }
  console.log(
    `${LOG} blueprint parsed — outline=${Array.isArray(blueprint.outline) ? blueprint.outline.length : 'n/a'} ` +
      `faq=${Array.isArray(blueprint.faq) ? blueprint.faq.length : 'n/a'} ` +
      `internalLinks=${Array.isArray(blueprint.internalLinks) ? blueprint.internalLinks.length : 'n/a'} ` +
      `externalCitations=${Array.isArray(blueprint.externalCitations) ? blueprint.externalCitations.length : 'n/a'} ` +
      `resourceCta=${blueprint.resourceCta ? `"${blueprint.resourceCta.title}"` : 'null'}`
  );
  // A keyword the user typed is never changed by the AI (exactKeyword.js).
  // The writer follows the same content type rules (contentWriter.js).
  const type = pageContentType(entry?.content_type);
  if (type) blueprint.contentType = type.id;
  const exact = applyExactKeyword(blueprint, entry);
  if (exact !== blueprint) console.log(`${LOG} exact keyword kept — primaryKeyword="${exact.primaryKeyword}" metaTitle="${exact.metaTitle}"${exact.metaTitle !== blueprint.metaTitle ? ` (AI wrote "${blueprint.metaTitle}")` : ''}`);
  return exact;
}
