// ============================================================================
// SEO Validation stage (CLAUDE.md §14) — pipeline step 10.
//
// Sits between the Content Writer (contentWriter.js's writePageContent())
// and the React Renderer (renderPage.js's renderPageTsx()) — see
// publishEntry.js's publishEntry(), the one call site this is wired into.
// Validates generated content BEFORE it's rendered/published. Never
// rewrites anything itself (only flags), and is purely ADVISORY — a failing
// result never blocks rendering/publishing and never triggers a
// regeneration loop; see publishEntry.js for exactly how the result is used.
//
// Deliberately ZERO Claude calls. Every check below is either structural
// (does the required field exist / is it the right shape) or a bounded
// regex/word-overlap heuristic — same "good enough, not a real NLP model"
// discipline as this codebase's other deterministic PSEO stages
// (contentGapAnalysis.js's classifyIntent(), contentMergeDedupe.js's
// wordOverlapSimilarity()). This intentionally does NOT attempt full
// semantic/prose-level fact-checking against the Knowledge Base (e.g. "does
// this sentence's claim logically follow from company data") — that would
// need an LLM judge and a real per-publish Claude cost. Instead it catches
// the highest-value, lowest-false-positive cases deterministically:
// specific checkable numbers/stats not found anywhere in the company's own
// data, and unresolved generation artifacts (failed-section markers,
// un-sourced [STAT: ...] placeholders) that should never reach a published
// page.
//
// Never throws — same "always the same shape, problems recorded in the
// result" convention as every other PSEO stage (readSiteProfile(),
// researchCompetitors(), analyzeContentGaps()).
// ============================================================================

import { numbersIn } from '../lib/statsVerify.js';
import { linkablePages } from './relatedPages.js';
import { toInternationalNumbers } from '../lib/englishText.js';

const LOG = '[pseo:seo-validation]';

// The ONE place this threshold is defined — every pass/fail decision below
// (valid, and each category's own `passed`) reads from this same value,
// never a second hardcoded number. Overridable per call via the `threshold`
// param; PSEO_VALIDATION_THRESHOLD is an optional env override for the
// default — same "local/deployment-tunable, not a required var" convention
// as PSEO_RESEARCH_FIXTURE (not added to env.js's required-vars list).
const ENV_THRESHOLD = Number(process.env.PSEO_VALIDATION_THRESHOLD);
export const DEFAULT_VALIDATION_THRESHOLD = Number.isFinite(ENV_THRESHOLD) ? ENV_THRESHOLD : 70;

// Category weights for the overall `score` — sum to 100. Quality and SEO
// weighted heaviest (structural correctness and on-page SEO are the most
// directly actionable/reliable signals this stage produces); factual and
// duplicate weighted lighter since they're narrower, higher-precision/
// lower-recall checks by design (see the module comment above).
const WEIGHTS = { quality: 30, factual: 20, seo: 30, duplicate: 20 };

const DUPLICATE_SIMILARITY_THRESHOLD = 0.6;
const MAX_CLAIMS_CHECKED = 30;

function clampScore(n) {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^\w\s]/g, '')
    .replace(/\s+/g, ' ');
}

// Jaccard word-overlap similarity — same small local helper duplicated a
// third time now across this codebase's PSEO stages (contentMergeDedupe.js,
// contentGapAnalysis.js), per CLAUDE.md §10's small-per-file-helper
// convention rather than a shared import.
function wordOverlapSimilarity(a, b) {
  const wordsA = new Set(a.split(' ').filter(Boolean));
  const wordsB = new Set(b.split(' ').filter(Boolean));
  if (!wordsA.size || !wordsB.size) return 0;
  let intersection = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) intersection++;
  }
  const union = wordsA.size + wordsB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function wordCount(text) {
  const t = String(text || '').trim();
  return t ? t.split(/\s+/).length : 0;
}

// Turns a list of { message, penalty, recommendation?, isHardRequirement? }
// entries into a { score, issues, recommendations, hardFailures } quad — the
// single place score deductions, their human-readable explanation, and an
// actionable fix (when one exists) are derived from the same data, so they
// can never drift apart (unlike computing them in separate passes).
// `recommendation` is optional per entry — not every issue has a crisper fix
// than the issue text itself. `isHardRequirement: true` marks an entry whose
// message ALSO belongs in `hardFailures` — read by validatePage() below to
// gate `valid` directly, independent of the weighted score (see the
// H1-as-question check in validateSeo() for why a purely scored penalty
// can't reliably enforce a real requirement on its own).
function scoreFromPenalties(penalties) {
  const score = clampScore(100 - penalties.reduce((sum, p) => sum + p.penalty, 0));
  const issues = penalties.map((p) => p.message);
  const recommendations = penalties.map((p) => p.recommendation).filter(Boolean);
  const hardFailures = penalties.filter((p) => p.isHardRequirement).map((p) => p.message);
  return { score, issues, recommendations, hardFailures };
}

// ---- Quality ----

// contentWriter.js's real placeholder ("[Content generation failed for this
// section: ... — please regenerate.]", also used for the conclusion) plus the
// older "[...failed...]" form. The old regex only knew the latter, so pages
// with failed sections passed validation.
const FAILED_MARKER_RE = /\[\.\.\.failed\.\.\.\]|\[Content generation failed\b[^\]]*\]/gi;
const STAT_MARKER_RE = /\[STAT:[^\]]*\]/gi;

// Same regex contentWriter.js's filterOutlineSections() filters BEFORE
// writing — this is the post-generation safety net, catching an
// older/malformed blueprint or content saved before that fix existed.
const FAQ_HEADING_RE = /frequently asked questions|^faqs?$/i;

// Internal editorial/production instructions that must never leak into
// published reader-facing copy — the writer occasionally echoes guidance
// text (e.g. "before publication, require review by...") as if it were real
// content, rather than treating it as an internal note. Distinctive enough
// phrasing that a false positive on genuine marketing copy is very unlikely.
const EDITORIAL_INSTRUCTION_RE = /\bbefore publication\b|\brequire review by\b|\bprovide this (?:framework|checklist|guide) as\b|\bfrom the content team\b|\b(?:writer|editor) should\b/i;

// `wordCountTarget` (optional, word-count-selector feature) — an
// already-resolved { min, max, ceiling } object (wordCountTarget.js's
// resolveWordCountTarget(), resolved once by publishEntry.js from the
// entry's own stored word_count_target and threaded straight through
// validatePage() below), or omitted/null to fall back to the original
// hardcoded 1,000-1,200/1,400 assumption — byte-for-byte the same behavior
// every entry had before this feature existed.
function validateQuality({ content, wordCountTarget }) {
  if (!content || typeof content !== 'object') {
    return { score: 0, issues: ['content is missing entirely'], recommendations: [] };
  }

  const penalties = [];
  // No standalone opening/answer-first paragraph is expected anymore
  // (contentWriter.js no longer generates content.answerFirst, and both
  // renderers no longer render it even if an older entry still has one) —
  // so there is deliberately no "missing/too short" or "generic opener"
  // penalty for it here. answerFirstText is still computed (always '' going
  // forward) since it's harmlessly folded into this function's word-count
  // total below.
  const answerFirstText = stripHtml(content.answerFirst);

  const sections = Array.isArray(content.sections) ? content.sections : [];
  if (!sections.length) {
    penalties.push({ message: 'no content sections found', penalty: 40, recommendation: 'Add real H2/H3 body sections — a page with only an opening has no real content.' });
  } else {
    const emptySections = sections.filter((s) => stripHtml(s?.bodyHtml).length < 40).length;
    if (emptySections) {
      penalties.push({
        message: `${emptySections} of ${sections.length} section(s) have little or no body content`,
        penalty: Math.min(30, emptySections * 10),
      });
    }
    const h1Count = sections.filter((s) => s?.level === 'h1').length;
    if (h1Count > 1) penalties.push({ message: `${h1Count} H1-level sections found — a page must have at most one H1`, penalty: 15 });
    const h2Count = sections.filter((s) => s?.level === 'h2').length;
    if (!h2Count) penalties.push({ message: 'no H2-level sections found — page has no real structure beneath the opening', penalty: 15 });

    // A second "Frequently Asked Questions"-shaped heading inside the normal
    // body sections — content.faq (checked separately below) is the ONLY
    // FAQ section a page should have. contentWriter.js's
    // filterOutlineSections() now prevents this at generation time; this
    // check is the safety net for older/malformed content that predates
    // that fix, so a regression is caught by validation rather than shipping
    // silently.
    const faqLikeSections = sections.filter((s) => FAQ_HEADING_RE.test((s?.heading || '').trim()));
    if (faqLikeSections.length) {
      penalties.push({
        message: `${faqLikeSections.length} body section(s) duplicate the FAQ heading ("${faqLikeSections[0]?.heading}") — a page must have exactly one FAQ section`,
        penalty: 20,
        recommendation: 'Remove the FAQ-shaped body section — the dedicated FAQ array is the only FAQ section a page should render.',
      });
    }

    // Heading hierarchy: an H3 must logically belong under an H2 — one that
    // appears BEFORE it in the section list, i.e. an H3 can never be the
    // page's first heading-level section. renderPage.js's own single H1 is
    // content.meta.title (checked separately in validateSeo() below), so
    // "h1" entries inside `sections` don't participate in this H2->H3
    // nesting check at all — only the h2/h3 relationship does.
    let sawH2 = false;
    let orphanH3Count = 0;
    for (const s of sections) {
      if (s?.level === 'h2') sawH2 = true;
      else if (s?.level === 'h3' && !sawH2) orphanH3Count++;
    }
    if (orphanH3Count > 0) {
      penalties.push({
        message: `${orphanH3Count} H3-level section(s) appear before any H2 — an H3 must be nested under a preceding H2, never a top-level section on its own`,
        penalty: Math.min(15, orphanH3Count * 5),
        recommendation: 'Move each orphan H3 under its intended H2, or promote it to an H2 if it is really a top-level section.',
      });
    }
  }

  const faq = Array.isArray(content.faq) ? content.faq : [];
  if (!faq.length) penalties.push({ message: 'FAQ section is missing or empty', penalty: 15 });

  const cta = content.cta;
  if (!cta || (!cta.headline && !cta.body)) penalties.push({ message: 'CTA is missing or incomplete', penalty: 10 });

  const allText = [answerFirstText, ...sections.map((s) => stripHtml(s?.bodyHtml)), ...faq.map((f) => stripHtml(f?.answerHtml)), stripHtml(content.conclusion?.bodyHtml)].join(' ');
  const failedMarkerCount = (allText.match(FAILED_MARKER_RE) || []).length;
  if (failedMarkerCount) {
    // A hard failure, not just a score penalty: a page with even one
    // placeholder must never publish, however well the rest scores.
    penalties.push({
      message: `${failedMarkerCount} section(s)/piece(s) contain a failed-generation placeholder ("[Content generation failed ...]") instead of content`,
      penalty: Math.min(30, failedMarkerCount * 10),
      recommendation: 'Regenerate the failed section(s); the page cannot publish with a placeholder in it.',
      isHardRequirement: true,
    });
  }
  const statMarkerCount = (allText.match(STAT_MARKER_RE) || []).length;
  if (statMarkerCount) {
    penalties.push({
      message: `${statMarkerCount} unresolved [STAT: ...] placeholder(s) found in the SAVED content — stripped at render time by both renderers (renderPage.js/staticPageRenderer.js), never sourced (CLAUDE.md §14, pipeline step 5 doesn't exist yet), so this is informational only, not a publish-blocking defect`,
      penalty: Math.min(15, statMarkerCount * 3),
    });
  }

  // Internal editorial/production instructions (e.g. "Before publication,
  // require review by...", "Provide this framework as a downloadable
  // checklist.") occasionally leak into the writer's actual prose instead of
  // being treated as an internal note — confirmed on a real generated page.
  // The primary fix is at the prompt level (contentWriter.js's
  // buildSectionPrompt() now explicitly forbids this); this is the
  // safety net that catches a regression.
  const editorialLeakCount = (allText.match(new RegExp(EDITORIAL_INSTRUCTION_RE.source, 'gi')) || []).length;
  if (editorialLeakCount) {
    penalties.push({
      message: `${editorialLeakCount} internal editorial/production instruction(s) leaked into the published content (e.g. "before publication...", "provide this framework as...") — these must be reader-facing content only`,
      penalty: Math.min(30, editorialLeakCount * 15),
      recommendation: 'Remove the internal instruction text entirely, or rewrite it as normal reader-facing prose.',
    });
  }

  // Full page length — answerFirst + sections + FAQ, matching what
  // contentWriter.js's own wordCountEstimate field already counts (recomputed
  // here rather than trusting that stored field, same "verify, don't just
  // trust a prior stage's own report" principle as this codebase's other
  // validation gates).
  const totalWords = wordCount(answerFirstText) + sections.reduce((n, s) => n + wordCount(stripHtml(s?.bodyHtml)), 0) + faq.reduce((n, f) => n + wordCount(stripHtml(f?.answerHtml)), 0);
  if (totalWords > 0 && totalWords < 300) {
    penalties.push({ message: `content is unusually short (~${totalWords} words) — may be incomplete`, penalty: 10 });
  }
  // Target is the entry's own selected word-count range (word-count-selector
  // feature — wordCountTarget.js) when one was set, else the original
  // 1,000-1,200 default. `effectiveMax`/`effectiveCeiling` below are exactly
  // wordCountTarget.min/max/ceiling when present; the literal fallback
  // numbers here (1200/1400) reproduce this check's own pre-feature values
  // for every entry with no explicit target — pages were confirmed drifting
  // to ~3,000 words without an enforced upper bound here, so this is a real,
  // scored check, not just a generation-time hint. The ceiling (a generous
  // buffer above the target max — see wordCountTarget.js's computeCeiling(),
  // "target max + 200, capped at the absolute 4,000-word limit") avoids
  // penalizing ordinary variance while still catching genuine overshoot,
  // whatever range was actually selected.
  //
  // FIX (real bug, confirmed via live testing, predates the word-count
  // selector): the original penalty here was capped at Math.min(20, ...) —
  // since `quality` is only 30/100 of the overall weighted score and the
  // pass threshold is 70, a 20-point quality hit (score 100->80) can NEVER
  // fail validation on its own, no matter how far over target a page runs. A
  // live-tested page at wordCountEstimate=2452 (roughly double the
  // 1,200-word ceiling) still reached `committed`/published with this cap in
  // place — the hard validation gate in publishEntry.js was never actually
  // triggered for a word-count violation alone. Rescaled so genuine,
  // meaningful overshoot (not ordinary variance just past the ceiling) can
  // push quality's own score below 70 by itself, capping at 40 rather than
  // 20 — e.g. 2,452 words against the 1,400 default ceiling still scores a
  // 40-point penalty (quality score 60), which correctly fails validation
  // and triggers the existing bounded forced-revision loop, unchanged. The
  // scaling itself (150 words of overshoot per +5 penalty) is unchanged by
  // this feature — only WHERE the ceiling sits now varies by the selected
  // range.
  const effectiveMin = wordCountTarget?.min ?? 1000;
  const effectiveMax = wordCountTarget?.max ?? 1200;
  const effectiveCeiling = wordCountTarget?.ceiling ?? 1400;
  // Comma-formatted (toLocaleString) — matches this check's own original,
  // pre-feature message text exactly for the default case ("1,000-1,200"),
  // and keeps a custom/predefined range's own numbers readable too (e.g.
  // "1,800-2,500").
  const rangeText = `${effectiveMin.toLocaleString('en-US')}-${effectiveMax.toLocaleString('en-US')}`;
  if (totalWords > effectiveCeiling) {
    penalties.push({
      message: `content is too long (~${totalWords} words) — target is ${rangeText} words per page`,
      penalty: Math.min(40, Math.round((totalWords - effectiveCeiling) / 150) * 5 + 10),
      recommendation: `Trim sections to fit the ${rangeText} word target — cut restated points and filler rather than substance.`,
    });
  }

  return scoreFromPenalties(penalties);
}

// ---- SEO ----

function validateSeo({ content, blueprint, entry, siteProfile, resourceMap }) {
  if (!content || typeof content !== 'object') {
    return { score: 0, issues: ['content is missing entirely'], recommendations: [] };
  }

  const penalties = [];
  const primaryKeyword = blueprint?.primaryKeyword || entry?.keyword || '';
  const primaryKeywordNorm = normalizeText(primaryKeyword);

  const title = content.meta?.title || '';
  const description = content.meta?.description || '';

  // "exactly one meaningful H1" — renderPage.js renders content.meta.title
  // AS the page's one and only <h1> (the hero heading), never one of
  // content.sections' own headings, so THIS is the actual H1 check, not a
  // separate one — an empty/missing title means a missing H1 on the
  // rendered page, not just a missing <title> tag.
  if (!title) {
    penalties.push({ message: 'meta title is missing (this also becomes the page\'s H1 — see renderPage.js)', penalty: 15, recommendation: 'Provide a meta title — it is rendered as the page\'s single H1.' });
  } else if (title.length < 15 || title.length > 70) {
    penalties.push({
      message: `meta title length (${title.length} chars) is outside the recommended ~15-70 char range`,
      penalty: 5,
      recommendation: 'Rewrite the meta title to roughly 15-70 characters.',
    });
  }
  if (primaryKeywordNorm && title && !normalizeText(title).includes(primaryKeywordNorm)) {
    penalties.push({
      message: 'primary keyword does not appear in the meta title',
      penalty: 10,
      recommendation: `Include "${primaryKeyword}" naturally in the meta title.`,
    });
  }

  // NOTE: there is deliberately no "H1 must be phrased as a question" check
  // here anymore. The H1 is no longer content.meta.title at all — both
  // renderers now derive it deterministically from entry.keyword (title-cased,
  // see staticPageRenderer.js's toTitleCase()), the exact same primary
  // keyword/topic the URL slug already comes from. There is nothing left for
  // an AI-output validator to catch: the H1 can no longer drift from the
  // primary keyword by construction, not by being checked after the fact.
  // (A prior version of this check required a QUESTION-form H1 for
  // informational pages — reverted per explicit correction: the H1 must be
  // the primary keyword/topic itself, not an invented question; H2/H3
  // headings may still be questions.)

  // Canonical/slug consistency — the page's URL slug (renderPage.js) is
  // derived directly from entry.keyword, and blueprint.primaryKeyword is
  // what pagePlanner.js actually planned the page around. If the two have
  // drifted apart, the slug/canonical URL no longer matches what the page
  // is actually about — a real, checkable inconsistency, not a duplicate of
  // the title/heading keyword checks above (those check keyword-in-content,
  // this checks keyword-vs-keyword).
  // Not for a typed (exact) keyword: primaryKeyword is forced to it (exactKeyword.js).
  if (entry?.keyword && blueprint?.primaryKeyword && !entry?.exact_keyword) {
    const entryKeywordNorm = normalizeText(entry.keyword);
    const blueprintKeywordNorm = normalizeText(blueprint.primaryKeyword);
    if (entryKeywordNorm !== blueprintKeywordNorm && wordOverlapSimilarity(entryKeywordNorm, blueprintKeywordNorm) < 0.5) {
      penalties.push({
        message: `the planned primary keyword ("${blueprint.primaryKeyword}") differs substantially from the entry's own target keyword ("${entry.keyword}") — the URL slug is derived from the entry keyword, so the page's canonical URL and its actual topic may not match`,
        penalty: 10,
        recommendation: 'Re-run planning for this entry, or confirm the drift between the target keyword and the planned primary keyword is intentional.',
      });
    }
  }

  if (!description) {
    penalties.push({ message: 'meta description is missing', penalty: 15, recommendation: 'Write a ~70-160 character meta description that includes the primary keyword.' });
  } else if (description.length < 70 || description.length > 160) {
    penalties.push({
      message: `meta description length (${description.length} chars) is outside the recommended ~70-160 char range`,
      penalty: 5,
      recommendation: 'Rewrite the meta description to roughly 70-160 characters.',
    });
  }
  if (primaryKeywordNorm && description && !normalizeText(description).includes(primaryKeywordNorm)) {
    penalties.push({
      message: 'primary keyword does not appear in the meta description',
      penalty: 10,
      recommendation: `Include "${primaryKeyword}" naturally in the meta description.`,
    });
  }

  if (title && description && normalizeText(title) === normalizeText(description)) {
    penalties.push({ message: 'meta title and meta description are identical', penalty: 5 });
  }

  const answerFirstText = stripHtml(content.answerFirst);
  if (primaryKeywordNorm && answerFirstText && !normalizeText(answerFirstText).includes(primaryKeywordNorm)) {
    penalties.push({ message: 'primary keyword does not appear in the answer-first opening', penalty: 10 });
  }

  const sections = Array.isArray(content.sections) ? content.sections : [];
  const h2Sections = sections.filter((s) => s?.level === 'h2');
  if (h2Sections.length < 2) {
    penalties.push({ message: `only ${h2Sections.length} H2-level section(s) — thin page structure for SEO`, penalty: 10 });
  }
  if (primaryKeywordNorm) {
    const keywordInHeading = h2Sections.some((s) => normalizeText(s?.heading).includes(primaryKeywordNorm));
    if (!keywordInHeading) penalties.push({ message: 'primary keyword does not appear in any H2 heading', penalty: 5 });
  }
  const headingTexts = sections.map((s) => normalizeText(s?.heading)).filter(Boolean);
  const dupHeadings = headingTexts.length - new Set(headingTexts).size;
  if (dupHeadings > 0) penalties.push({ message: `${dupHeadings} duplicate heading(s) found`, penalty: 5 });

  const faq = Array.isArray(content.faq) ? content.faq : [];
  if (faq.length < 2) {
    penalties.push({
      message: `thin FAQ coverage (${faq.length} question(s))`,
      penalty: 10,
      recommendation: 'Add more FAQ entries — thin FAQ coverage is weak for featured-snippet/AEO retrieval.',
    });
  } else {
    // GEO/AEO: a one-line FAQ answer reads poorly as a featured snippet or
    // an AI-answer-tool citation — this is why AEO cares about FAQ QUALITY,
    // not just count.
    const thinAnswers = faq.filter((f) => wordCount(stripHtml(f?.answerHtml)) < 15).length;
    if (thinAnswers) {
      penalties.push({
        message: `${thinAnswers} of ${faq.length} FAQ answer(s) are very short (under 15 words) — weak for AI-answer/featured-snippet retrieval`,
        penalty: Math.min(15, thinAnswers * 5),
        recommendation: 'Expand short FAQ answers into a real, direct 1-3 sentence answer.',
      });
    }
  }

  // GEO/AEO: topical coverage — do the blueprint's own secondary keywords
  // (topically-related terms pagePlanner.js chose deliberately) actually
  // show up anywhere on the page? A page that ignores its planned secondary
  // keywords entirely has narrower topical coverage than it was designed
  // to have, which matters for both AI-answer-tool retrieval and ordinary
  // search relevance.
  if (Array.isArray(blueprint?.secondaryKeywords) && blueprint.secondaryKeywords.length) {
    const bodyForCoverage = normalizeText(
      [answerFirstText, ...sections.map((s) => stripHtml(s?.bodyHtml)), ...faq.map((f) => stripHtml(f?.answerHtml))].join(' ')
    );
    const missingSecondary = blueprint.secondaryKeywords.filter((kw) => kw && !bodyForCoverage.includes(normalizeText(kw)));
    if (missingSecondary.length > blueprint.secondaryKeywords.length / 2) {
      penalties.push({
        message: `${missingSecondary.length} of ${blueprint.secondaryKeywords.length} planned secondary keywords never appear on the page: ${missingSecondary.join(', ')}`,
        penalty: 5,
        recommendation: 'Work more of the planned secondary keywords naturally into the body content to widen topical coverage.',
      });
    }
  }

  // Image alt-text coverage — best-effort, "where applicable": PSEO content
  // doesn't reference generated images today (contentWriter.js's output has
  // no image field), so this only ever finds something to flag if raw
  // <img> HTML somehow ended up inside a written field. Zero images present
  // (the normal case) means zero penalty, not a missing-images penalty.
  const htmlFields = [content.answerFirst, ...sections.map((s) => s?.bodyHtml), ...faq.map((f) => f?.answerHtml)].filter(Boolean).join(' ');
  const imgTags = htmlFields.match(/<img\b[^>]*>/gi) || [];
  const imgsMissingAlt = imgTags.filter((tag) => !/\balt\s*=\s*["'][^"']+["']/i.test(tag)).length;
  if (imgsMissingAlt) {
    penalties.push({
      message: `${imgsMissingAlt} of ${imgTags.length} <img> tag(s) in the content have no (or empty) alt text`,
      penalty: Math.min(10, imgsMissingAlt * 5),
      recommendation: 'Add descriptive alt text to every image in the content.',
    });
  }

  const cta = content.cta;
  if (!cta) {
    penalties.push({ message: 'CTA is missing', penalty: 10 });
  } else {
    const path = cta.primaryActionPath || cta.primaryAction;
    if (path && typeof path === 'string' && !/^(\/|mailto:|tel:)/.test(path.trim())) {
      penalties.push({ message: `CTA action "${path}" does not look like a real internal path (expected to start with "/")`, penalty: 5 });
    }
  }

  const internalLinks = Array.isArray(content.internalLinks) ? content.internalLinks : [];
  const validPaths = new Set(['/', ...linkablePages(siteProfile).map((p) => p.path)]);
  if (!internalLinks.length) {
    penalties.push({ message: 'no internal links found', penalty: 10, recommendation: 'Add at least one internal link to a real page on the site.' });
  } else {
    const invalidLinks = internalLinks.filter((l) => l?.toPath && !validPaths.has(l.toPath));
    if (invalidLinks.length) {
      penalties.push({
        message: `${invalidLinks.length} internal link(s) point to a path not found on the site: ${invalidLinks.map((l) => l.toPath).join(', ')}`,
        penalty: Math.min(15, invalidLinks.length * 5),
      });
    }
    // Target is 4-6 internal links per page (pagePlanner.js requirement 9) —
    // a soft, scored penalty here, NOT a hard failure: a genuinely thin site
    // (few real existingPages) can legitimately never reach 4-6 without
    // inventing/repeating links, which is explicitly worse than falling
    // short honestly. Only penalizes when enough REAL distinct targets
    // (validPaths) actually exist to have made 4-6 achievable — never faults
    // a page for a shortfall the site's own structure made impossible.
    const MIN_INTERNAL_LINKS = 4;
    if (internalLinks.length < MIN_INTERNAL_LINKS && validPaths.size >= MIN_INTERNAL_LINKS) {
      penalties.push({
        message: `only ${internalLinks.length} internal link(s) — target is at least ${MIN_INTERNAL_LINKS} (this site has ${validPaths.size} real page(s) available to link to)`,
        penalty: Math.min(10, (MIN_INTERNAL_LINKS - internalLinks.length) * 3),
        recommendation: `Add ${MIN_INTERNAL_LINKS - internalLinks.length} more internal link(s) to other real pages on the site, with distinct anchor text.`,
      });
    }
    // Repeated anchor text — confirmed real risk (pagePlanner.js's own
    // instruction can still be ignored by the model): the exact same anchor
    // text used for two or more links reads as spammy/templated, not
    // contextually relevant. Case-insensitive, trimmed comparison; only
    // flags a text that's reused, never a single occurrence.
    const anchorCounts = new Map();
    for (const l of internalLinks) {
      const anchor = (l?.anchorText || '').trim().toLowerCase();
      if (!anchor) continue;
      anchorCounts.set(anchor, (anchorCounts.get(anchor) || 0) + 1);
    }
    const repeatedAnchors = [...anchorCounts.entries()].filter(([, count]) => count > 1);
    if (repeatedAnchors.length) {
      penalties.push({
        message: `${repeatedAnchors.length} anchor text value(s) reused across multiple internal links: ${repeatedAnchors.map(([text, count]) => `"${text}" (${count}x)`).join(', ')}`,
        penalty: Math.min(10, repeatedAnchors.length * 4),
        recommendation: 'Vary the anchor text for each internal link, even when linking to the same page twice.',
      });
    }
  }

  // Resource-Based CTA feature, Phase 2. Second, independent safety net on
  // top of contentWriter.js's validateResourceCta() — that's the PRIMARY
  // gate (an invalid url is already dropped to null before content is ever
  // saved), this re-checks the same rule again here rather than assuming
  // the earlier gate can never be bypassed or drift out of sync. A missing/
  // null resourceCta is explicitly NOT penalized — unlike the company's own
  // `cta` above, a resource match is never guaranteed to exist for a given
  // page, so "no relevant resource" is a normal, valid outcome, not a
  // defect.
  const resourceCta = content.resourceCta;
  if (resourceCta) {
    const validResourceUrls = new Set((Array.isArray(resourceMap) ? resourceMap : []).map((r) => r?.url).filter(Boolean));
    if (!resourceCta.title || !resourceCta.url) {
      penalties.push({ message: 'resourceCta is present but missing a title or url', penalty: 10 });
    } else if (!validResourceUrls.has(resourceCta.url)) {
      penalties.push({
        message: `resourceCta url "${resourceCta.url}" does not match any url in this project's resource_map — it should have been dropped to null`,
        penalty: 15,
      });
    }
  }

  // Obvious keyword stuffing — density of the primary keyword phrase across
  // the full body text (headings/meta excluded, this is about body prose).
  if (primaryKeywordNorm) {
    const bodyText = normalizeText([answerFirstText, ...sections.map((s) => stripHtml(s?.bodyHtml))].join(' '));
    const totalWords = wordCount(bodyText);
    const keywordWordCount = primaryKeywordNorm.split(' ').filter(Boolean).length;
    const occurrences = bodyText.split(primaryKeywordNorm).length - 1;
    const density = totalWords > 0 ? (occurrences * keywordWordCount) / totalWords : 0;
    if (occurrences > 0 && density > 0.03) {
      penalties.push({
        message: `possible keyword stuffing — "${primaryKeyword}" appears ${occurrences} time(s) (~${(density * 100).toFixed(1)}% density)`,
        penalty: 10,
        recommendation: 'Reduce repetition of the primary keyword and rely more on natural variations/synonyms.',
      });
    }
  }

  return scoreFromPenalties(penalties);
}

// ---- Factual accuracy ----

// Only specific, checkable claim shapes — percentages, currency amounts,
// "since YYYY", "N years", and "N <clients/projects/...>" counts. Deliberately
// narrow: a broader "does this sentence match the KB" check would need real
// semantic understanding (an LLM judge), not a regex — see the module
// comment above for why that's not done here.
const CLAIM_PATTERNS = [
  // No trailing \b after "%" — "%" is a non-word char, so a boundary can
  // never exist between it and a following space/non-word char, which
  // silently made this pattern never match anything (confirmed by a test
  // failure, not caught by inspection alone). Decimals are part of the
  // claim ("30.1%", not just "1%").
  /(?<![\d.])\d{1,3}(?:\.\d+)?\s?%/g,
  /\$[\d,]+(?:\.\d+)?\s*(?:k|m|million|billion)?\b/gi,
  // Indian currency and units: "₹1.2 lakh crore", "Rs. 6.14 lakh crore",
  // "INR 500 crore", "1028.61 million".
  /(?:₹|\brs\.?|\binr)\s?[\d,]+(?:\.\d+)?(?:\s*(?:lakh|crore|million|billion|thousand|mn|bn|cr)\b)*/gi,
  /(?<![\d.,])\d[\d,]*(?:\.\d+)?\s*(?:lakh|crore|million|billion)\b/gi,
  /\bsince\s+(?:19|20)\d{2}\b/gi,
  /\b\d+\+?\s*years?\b/gi,
  /\b[\d,]{2,}\+?\s*(?:clients?|customers?|projects?|employees?|locations?|awards?|countries?)\b/gi,
];

export function extractClaims(text) {
  const claims = new Set();
  for (const re of CLAIM_PATTERNS) {
    const matches = text.match(re) || [];
    for (const m of matches) claims.add(m.trim());
  }
  return [...claims];
}

// Phone numbers, email addresses, and certification codes (ISO 9001,
// AS9100, ...) are fixed, mechanically-extractable patterns, unlike a
// product/service/location NAME — extracting those reliably needs real
// named-entity recognition, which a regex can't do without a high
// false-positive rate (exactly the "never falsely flag distinct content"
// risk this module's own rules warn against). So contact details and
// certifications get their own precise, KB-typed-field check below;
// products/services/locations remain intentionally unchecked — see the
// module comment at the top of this file.
const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g;
const EMAIL_RE = /\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b/gi;
const CERTIFICATION_RE = /\b(?:ISO|AS|NADCAP|ITAR|OSHA|ANSI|ASME)[\s-]?\d{2,6}(?::\d{4})?\b/gi;

function extractContactAndCertificationClaims(text) {
  const claims = [];
  for (const m of text.match(PHONE_RE) || []) claims.push({ claim: m.trim(), type: 'phone' });
  for (const m of text.match(EMAIL_RE) || []) claims.push({ claim: m.trim(), type: 'email' });
  for (const m of text.match(CERTIFICATION_RE) || []) claims.push({ claim: m.trim(), type: 'certification' });
  return claims;
}

// Returns { score, issues, unsupportedClaims, warning }. `warning` (not part
// of the final `factual` object shape — validatePage() lifts it into the
// top-level `warnings` array) exists specifically for the "no company data
// at all" case: this stage can't verify anything then, but that's a
// capability gap, not a content defect, so it must never read as a failure.
//
// `knowledgeBase` (optional, the STRUCTURED object from
// extractKnowledgeBase() — publishEntry.js only threads it through on a
// freshly-regenerated entry, never on the free cached-content path, so this
// must degrade gracefully when it's absent) unlocks the contact-detail/
// certification checks below, which need typed fields
// (contactInformation.phone/.email, certifications[]) that a flat text
// corpus alone can't provide a precise match against.
function validateFactual({ content, companyDataText, knowledgeBase }) {
  if (!content || typeof content !== 'object') {
    return { score: 0, issues: ['content is missing entirely'], unsupportedClaims: [], warning: null, recommendations: [] };
  }

  const sections = Array.isArray(content.sections) ? content.sections : [];
  const faq = Array.isArray(content.faq) ? content.faq : [];
  const fields = [
    { field: 'answerFirst', text: stripHtml(content.answerFirst) },
    ...sections.map((s, i) => ({ field: `sections[${i}] "${s?.heading || ''}"`, text: stripHtml(s?.bodyHtml) })),
    ...faq.map((f, i) => ({ field: `faq[${i}] "${f?.question || ''}"`, text: stripHtml(f?.answerHtml) })),
    { field: 'conclusion', text: stripHtml(content.conclusion?.bodyHtml) },
  ];

  // Pages generated with stats research (content.stats is an array, even an
  // empty one) are strict: every number must be backed by the company data
  // or a verified stat, and any unsupported number fails the page outright.
  const strict = Array.isArray(content.stats);
  // A stat's number counts in its source form ("6.5 crore") and in the
  // international form the page uses ("65 million").
  const statNumbers = new Set(
    (strict ? content.stats : []).flatMap((s) => [
      ...numbersIn(s?.value),
      ...numbersIn(s?.displayValue || toInternationalNumbers(s?.value)),
      // A verified data series (Graphs & charts): every point and its label (years).
      ...(Array.isArray(s?.series?.points) ? s.series.points.flatMap((p) => [...numbersIn(p?.value), ...numbersIn(p?.label)]) : []),
    ])
  );
  const backedByStat = (claim) => {
    const nums = numbersIn(claim);
    return nums.length > 0 && nums.every((n) => statNumbers.has(n));
  };

  if (!strict && (!companyDataText || !String(companyDataText).trim())) {
    return {
      score: 100,
      issues: [],
      unsupportedClaims: [],
      recommendations: [],
      warning: 'No company data available — factual claims could not be verified against a source of truth',
    };
  }

  const corpus = String(companyDataText || '').toLowerCase();
  const unsupportedClaims = [];
  let checked = 0;

  const knownPhoneDigits = knowledgeBase?.contactInformation?.phone ? knowledgeBase.contactInformation.phone.replace(/\D/g, '') : null;
  const knownEmail = knowledgeBase?.contactInformation?.email ? knowledgeBase.contactInformation.email.toLowerCase() : null;
  const knownCertifications = Array.isArray(knowledgeBase?.certifications) ? knowledgeBase.certifications.map((c) => normalizeText(c)) : [];

  for (const { field, text } of fields) {
    if (!text || checked >= MAX_CLAIMS_CHECKED) continue;

    for (const claim of extractClaims(text)) {
      if (checked >= MAX_CLAIMS_CHECKED) break;
      checked++;
      if (!(corpus && corpus.includes(claim.toLowerCase())) && !backedByStat(claim)) {
        const idx = text.toLowerCase().indexOf(claim.toLowerCase());
        const context = idx >= 0 ? text.slice(Math.max(0, idx - 30), idx + claim.length + 30).trim() : text.slice(0, 80);
        unsupportedClaims.push({ claim, field, context, type: 'numeric' });
      }
    }

    // Only runs when the structured Knowledge Base was actually passed
    // through — a plain substring search against companyDataText isn't
    // precise enough for a phone number (which can be formatted several
    // different ways) or an email/certification code.
    if (knowledgeBase) {
      for (const { claim, type } of extractContactAndCertificationClaims(text)) {
        if (checked >= MAX_CLAIMS_CHECKED) break;
        checked++;
        let supported = false;
        if (type === 'phone') {
          const claimDigits = claim.replace(/\D/g, '');
          supported = Boolean(knownPhoneDigits && claimDigits && knownPhoneDigits.slice(-7) === claimDigits.slice(-7));
        } else if (type === 'email') {
          supported = Boolean(knownEmail && claim.toLowerCase() === knownEmail);
        } else if (type === 'certification') {
          const claimNorm = normalizeText(claim);
          supported = knownCertifications.some((c) => c.includes(claimNorm) || claimNorm.includes(c));
        }
        if (!supported) {
          const idx = text.indexOf(claim);
          const context = idx >= 0 ? text.slice(Math.max(0, idx - 30), idx + claim.length + 30).trim() : text.slice(0, 80);
          unsupportedClaims.push({ claim, field, context, type });
        }
      }
    }
  }

  const penalties = unsupportedClaims.map((c) => {
    const unsourcedNumber = strict && c.type === 'numeric';
    return {
      message: unsourcedNumber
        ? `unsupported number "${c.claim}" in ${c.field} — not in the company data or the page's verified statistics`
        : `unsupported ${c.type === 'numeric' ? '' : `${c.type} `}claim "${c.claim}" in ${c.field} — not found in company data/Knowledge Base`,
      penalty: c.type === 'phone' || c.type === 'email' ? 25 : 15,
      recommendation: unsourcedNumber
        ? `Remove "${c.claim}" or replace it with one of the verified statistics, exactly as given, with its [Sn] marker.`
        : `Remove or correct "${c.claim}" — it doesn't appear in the company's own data.`,
      isHardRequirement: unsourcedNumber,
    };
  });
  const { score, issues, recommendations, hardFailures } = scoreFromPenalties(penalties);
  return { score, issues, unsupportedClaims, warning: null, recommendations, hardFailures };
}

// ---- Duplicate check ----

function buildPageSignature({ title, leadText, headings }) {
  return normalizeText([title, stripHtml(leadText), (headings || []).join(' ')].filter(Boolean).join(' '));
}

// A short (<=2 word) title carries much weaker duplicate evidence than a
// full title+lead+headings signature — comparing "Services" against a new
// page's whole signature via a flat threshold would false-positive on
// almost anything remotely related. Same short-topic safeguard already
// proven out in contentGapAnalysis.js's isCoveredBySite() (0.9 for <=2
// words), duplicated here per this codebase's small-per-file-helper
// convention rather than a shared import.
function matchThresholdFor(topic) {
  const wordCountInTopic = String(topic || '').split(' ').filter(Boolean).length;
  return wordCountInTopic <= 2 ? 0.9 : DUPLICATE_SIMILARITY_THRESHOLD;
}

// FAQ-specific duplicate check — CLAUDE.md's own duplicate-content check
// above compares whole-page signatures (title+lead+headings), which is too
// coarse to catch two DIFFERENT pages sharing the same (or near-identical)
// individual FAQ question, the exact failure mode this exists to catch.
// `existingFaqs`: a flat [{ entryId, keyword, question }] list assembled by
// the caller from every other page's own FAQ array (publishEntry.js's
// fetchExistingPublishedPages()) — kept flat rather than nested per-page so
// this loop stays a simple O(current x existing) comparison.
const FAQ_DUPLICATE_THRESHOLD = 0.75;

function validateFaqUniqueness({ content, entry, existingFaqs }) {
  const faq = Array.isArray(content?.faq) ? content.faq : [];
  if (!faq.length || !Array.isArray(existingFaqs) || !existingFaqs.length) return { matches: [] };

  const matches = [];
  for (const item of faq) {
    const questionNorm = normalizeText(item?.question);
    if (!questionNorm) continue;
    for (const other of existingFaqs) {
      if (other.entryId === entry?.id) continue; // never compare a page against its own FAQ
      const otherNorm = normalizeText(other.question);
      if (!otherNorm) continue;
      const exact = questionNorm === otherNorm;
      const similarity = exact ? 1 : wordOverlapSimilarity(questionNorm, otherNorm);
      if (exact || similarity >= FAQ_DUPLICATE_THRESHOLD) {
        matches.push({
          question: item.question,
          matchedQuestion: other.question,
          matchedEntryId: other.entryId,
          matchedKeyword: other.keyword || null,
          similarity: Number(similarity.toFixed(2)),
        });
        break; // one flagged match per question is enough to penalize it
      }
    }
  }
  return { matches };
}

// Compares against three independent sources of "content that might already
// exist": other PUBLISHED PSEO ENTRIES (existingPublishedPages — the
// original check), the SITE'S OWN REGULAR PAGES (siteProfile.existingPages —
// e.g. a real About/Services page a new PSEO page might unintentionally
// duplicate), and — new — other PUBLISHED PSEO ENTRIES' OWN FAQ QUESTIONS
// (existingPublishedPages[].faq, validateFaqUniqueness() above), since two
// pages can have entirely distinct titles/leads/headings while still
// repeating the same FAQ question verbatim. `existingPublishedPages`:
// [{ id, keyword, title, leadText, headings, faq: [{question}] }] —
// pre-fetched by the caller (publishEntry.js); `siteProfile` is whatever
// readSiteProfile()/buildExternalSiteProfile() already produced — this
// stays a pure function with no Supabase/network dependency either way,
// same convention as every other check here.
function validateDuplicate({ content, entry, siteProfile, existingPublishedPages }) {
  if (!content || typeof content !== 'object') {
    return { score: 0, issues: ['content is missing entirely'], matches: [], recommendations: [] };
  }

  const currentKeywordNorm = normalizeText(entry?.keyword);
  const currentSignature = buildPageSignature({
    title: content.meta?.title,
    leadText: content.answerFirst,
    headings: (Array.isArray(content.sections) ? content.sections : []).map((s) => s?.heading).filter(Boolean),
  });

  const matches = [];

  for (const other of existingPublishedPages || []) {
    if (!other || other.id === entry?.id) continue;

    const otherKeywordNorm = normalizeText(other.keyword);
    if (currentKeywordNorm && otherKeywordNorm && currentKeywordNorm === otherKeywordNorm) {
      matches.push({ entryId: other.id, keyword: other.keyword, title: other.title || null, similarity: 1, matchType: 'exact-keyword' });
      continue;
    }

    const otherSignature = buildPageSignature({ title: other.title, leadText: other.leadText, headings: other.headings });
    if (!otherSignature || !currentSignature) continue;
    const similarity = wordOverlapSimilarity(currentSignature, otherSignature);
    if (similarity >= DUPLICATE_SIMILARITY_THRESHOLD) {
      matches.push({
        entryId: other.id,
        keyword: other.keyword,
        title: other.title || null,
        similarity: Number(similarity.toFixed(2)),
        matchType: 'content-overlap',
      });
    }
  }

  // Site pages only ever have a title (no lead/headings available) — a
  // deliberately lighter-weight, title-only comparison, guarded by
  // matchThresholdFor()'s short-topic safeguard above.
  const currentTitleNorm = normalizeText(content.meta?.title);
  for (const page of siteProfile?.existingPages || []) {
    const pageTitleNorm = normalizeText(page?.title);
    if (!pageTitleNorm || !currentTitleNorm) continue;
    const exact = pageTitleNorm === currentTitleNorm;
    const similarity = exact ? 1 : wordOverlapSimilarity(currentTitleNorm, pageTitleNorm);
    if (exact || similarity >= matchThresholdFor(page.title)) {
      matches.push({
        entryId: null,
        keyword: null,
        title: page.title,
        path: page.path || null,
        similarity: Number(similarity.toFixed(2)),
        matchType: 'existing-site-page',
      });
    }
  }

  const { matches: faqMatches } = validateFaqUniqueness({ content, entry, existingFaqs: (existingPublishedPages || []).flatMap((p) => (p.faq || []).map((f) => ({ entryId: p.id, keyword: p.keyword, question: f.question }))) });

  const penalties = [
    ...matches.map((m) => ({
      message: `substantially similar to an existing ${m.matchType === 'existing-site-page' ? 'site' : 'published PSEO'} page "${m.title || m.keyword}"${
        m.path ? ` (${m.path})` : ''
      } (${m.matchType}, similarity ${Math.round(m.similarity * 100)}%)`,
      penalty: m.matchType === 'exact-keyword' ? 40 : 25,
      recommendation: 'Differentiate this page\'s angle/title from the matched page, or merge the two if they genuinely cover the same topic.',
    })),
    ...faqMatches.map((m) => ({
      message: `FAQ question "${m.question}" is a near-duplicate of another page's FAQ question "${m.matchedQuestion}"${
        m.matchedKeyword ? ` (page for "${m.matchedKeyword}")` : ''
      } (similarity ${Math.round(m.similarity * 100)}%)`,
      penalty: 15,
      recommendation: 'Rewrite this FAQ question/answer for this page\'s own specific audience/angle, or remove it if it genuinely duplicates another page\'s question.',
    })),
  ];
  const { score, issues, recommendations } = scoreFromPenalties(penalties);
  return { score, issues, matches: [...matches, ...faqMatches.map((m) => ({ ...m, matchType: 'faq-duplicate' }))], recommendations };
}

// Validates a page's already-written content (writePageContent()'s output)
// BEFORE it's rendered/published. Synchronous and pure — no Supabase, no
// Claude, no network — same "deterministic, no I/O" discipline as
// renderPage.js's renderPageTsx(). Never throws: an unexpected internal bug
// degrades to a conservative "not valid" result with the error recorded in
// `issues`, rather than propagating an exception into publishEntry() (which
// also wraps this call in its own try/catch as a second safety net, same
// belt-and-suspenders convention this codebase already uses for
// extractKnowledgeBase()).
// `wordCountTarget` (optional, word-count-selector feature) — an
// already-resolved { min, max, ceiling } object (wordCountTarget.js's
// resolveWordCountTarget(), resolved once by publishEntry.js from
// entry.word_count_target), threaded straight into validateQuality()'s own
// content-length check below. Omitted/null preserves the exact original
// 1,000-1,200/1,400 behavior.
export function validatePage({
  content,
  blueprint,
  siteProfile,
  entry,
  companyDataText,
  knowledgeBase,
  existingPublishedPages = [],
  threshold = DEFAULT_VALIDATION_THRESHOLD,
  resourceMap,
  wordCountTarget,
}) {
  const validatedAt = new Date().toISOString();
  console.log(`${LOG} starting — entryId=${entry?.id || 'unknown'} threshold=${threshold}`);

  try {
    const warnings = [];
    const errors = [];
    if (!content || typeof content !== 'object') {
      errors.push('content is missing entirely — nothing to validate');
    }

    const qualityResult = validateQuality({ content, wordCountTarget });
    const seoResult = validateSeo({ content, blueprint, entry, siteProfile, resourceMap });
    const factualResult = validateFactual({ content, companyDataText, knowledgeBase });
    if (factualResult.warning) warnings.push(factualResult.warning);
    const duplicateResult = validateDuplicate({ content, entry, siteProfile, existingPublishedPages });

    // Hard requirements — a real, checkable rule (today: H1-as-question for
    // an informational page) that must gate `valid` directly, never diluted
    // by the weighted score across all four categories. See validateSeo()'s
    // own comment on the H1 check for why a purely scored penalty can't
    // reliably enforce this on its own.
    errors.push(...(seoResult.hardFailures || []));
    errors.push(...(qualityResult.hardFailures || [])); // failed-section placeholders
    errors.push(...(factualResult.hardFailures || [])); // unsupported numbers when stats are on

    const quality = { score: qualityResult.score, passed: qualityResult.score >= threshold, issues: qualityResult.issues };
    const seo = { score: seoResult.score, passed: seoResult.score >= threshold, issues: seoResult.issues };
    const factual = {
      score: factualResult.score,
      passed: factualResult.score >= threshold,
      unsupportedClaims: factualResult.unsupportedClaims,
      issues: factualResult.issues,
    };
    const duplicate = {
      score: duplicateResult.score,
      passed: duplicateResult.score >= threshold,
      matches: duplicateResult.matches,
      issues: duplicateResult.issues,
    };

    const score = clampScore(
      (quality.score * WEIGHTS.quality + factual.score * WEIGHTS.factual + seo.score * WEIGHTS.seo + duplicate.score * WEIGHTS.duplicate) / 100
    );
    // `errors` now genuinely gates validity, not just score — a hard
    // requirement (e.g. H1-as-question on an informational page) must fail
    // the page regardless of how high the weighted score otherwise is; see
    // the `errors.push(...seoResult.hardFailures)` line above.
    const valid = score >= threshold && errors.length === 0;
    const issues = [...quality.issues, ...factual.issues, ...seo.issues, ...duplicate.issues];

    // Deduped, actionable next steps — each category's own penalty pass
    // already carries a `recommendation` string where a crisper fix than
    // the issue text exists (scoreFromPenalties() collects it); not every
    // issue has one, so this list is a subset of `issues`, not a 1:1 map.
    const recommendations = [
      ...new Set([...qualityResult.recommendations, ...seoResult.recommendations, ...factualResult.recommendations, ...duplicateResult.recommendations]),
    ];

    console.log(
      `${LOG} done — score=${score} valid=${valid} quality=${quality.score} factual=${factual.score} ` +
        `seo=${seo.score} duplicate=${duplicate.score} issues=${issues.length} recommendations=${recommendations.length}`
    );

    return { valid, score, quality, factual, seo, duplicate, issues, warnings, errors, recommendations, validatedAt };
  } catch (err) {
    console.error(`${LOG} validation failed unexpectedly:`, err);
    return {
      valid: false,
      score: 0,
      quality: { score: 0, passed: false, issues: [] },
      factual: { score: 0, passed: false, unsupportedClaims: [], issues: [] },
      seo: { score: 0, passed: false, issues: [] },
      duplicate: { score: 0, passed: false, matches: [], issues: [] },
      issues: [`SEO validation itself failed unexpectedly: ${err.message}`],
      warnings: [],
      errors: [`SEO validation itself failed unexpectedly: ${err.message}`],
      recommendations: [],
      validatedAt,
    };
  }
}
