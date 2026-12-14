import * as cheerio from 'cheerio';
import { linkablePages } from './relatedPages.js';
import { generateText } from '../lib/aiProvider.js';
import { htmlHasNonLatinScript, toInternationalNumbers } from '../lib/englishText.js';
import { computeCeiling } from './wordCountTarget.js';
import { pageRulesBlock } from './contentTypes.js';
import { extractClaims } from './seoValidation.js';

const LOG = '[pseo:content-writer]';
const MAX_TOKENS = 4000; // one section/FAQ-answer/answer-first block per call — plenty of headroom
const SECTION_RETRIES = 1; // "retry once, then degrade" per CLAUDE.md §14 — an error marker for a section, but a dropped item for FAQ (see the FAQ loop below)
const MAX_CONSECUTIVE_FAILURES = 2; // this many failed pieces in a row (each already retried) stops the page

// Word-budget control — confirmed in real testing the writer overshoots
// badly (~6,300 words) against a fixed word target without an explicit
// per-call length instruction; qualitative guidance alone wasn't enough.
// The target itself is now page-type-driven (a pillar guide and a
// comparison page warrant very different lengths), used to compute a live,
// shrinking per-section budget as the loop below actually writes content —
// not just a static pre-plan that ignores real overshoot.
// This is now the page's literal FIRST BODY PARAGRAPH (not a separately
// styled "lead" block — see renderPage.js/staticPageRenderer.js, which no
// longer give it any distinct visual treatment) — it must be a genuinely
// complete, self-contained GEO/AEO answer to the H1 question, not a punchy
// tease. Sized for a real snippet-worthy answer (most featured-snippet/
// AI-answer-tool citations run 40-60 words) rather than the old 40-word
// "standfirst" cap, which was deliberately tiny because it used to compete
// with a separate lead paragraph — that separate block no longer exists.
const ANSWER_FIRST_WORD_BUDGET = 55;
const MIN_SECTION_WORD_BUDGET = 60; // floor so a many-section page never gets an unusably tiny instruction
const FAQ_MIN_WORD_BUDGET = 20; // floor for one FAQ answer — a real 2-3 sentence answer still needs some room even when the overall budget is nearly exhausted
// Conclusion — the final wrap-up paragraph rendered as its own section,
// after FAQ, immediately before the CTA. Short by design: it exists to
// summarize the page's key takeaway and bridge into the CTA that follows,
// not to restate the article.
const CONCLUSION_WORD_BUDGET = 70;

// Every page type targets the same 1,000-1,200 word range — a deliberate,
// uniform target (not page-type-driven variance like the old 1,200-3,000
// spread) per this codebase's explicit content-length requirement: pages
// were becoming ~3,000 words and needed to be concise and focused, not
// long-form by default for some page types. Matched by substring against
// the blueprint's pageType (Claude's own free-text wording from step 3, not
// a strict enum) purely so a future page-type-specific exception could be
// reintroduced here without touching call sites — today every pattern maps
// to the same range.
const PAGE_TYPE_RANGES = [
  { pattern: /landing|pillar|guide/i, min: 1000, max: 1200 },
  { pattern: /article|blog/i, min: 1000, max: 1200 },
  { pattern: /comparison/i, min: 1000, max: 1200 },
];
const DEFAULT_RANGE = { min: 1000, max: 1200 };

function pickTargetRange(pageType) {
  if (typeof pageType === 'string') {
    const match = PAGE_TYPE_RANGES.find((r) => r.pattern.test(pageType));
    if (match) return { min: match.min, max: match.max };
  }
  return DEFAULT_RANGE;
}

// The effective { min, max, ceiling } this run actually writes to — an
// explicit, already-resolved wordCountTarget (word-count-selector feature:
// wordCountTarget.js's resolveWordCountTarget(), called once by
// getContentForEntry()/publishEntry.js from the entry's own stored
// word_count_target) always wins when present; falling back to the
// existing pageType-based pickTargetRange() + computeCeiling() exactly
// reproduces this function's original, pre-feature behavior (default
// 1000-1200/1400) for every entry with no explicit target — which is every
// entry that existed before this feature shipped, and every new one that
// simply doesn't set one.
function resolveEffectiveRange(pageType, wordCountTarget) {
  if (wordCountTarget) return wordCountTarget;
  const { min, max } = pickTargetRange(pageType);
  return { min, max, ceiling: computeCeiling(max) };
}
// H2s are the page's main sections (the bulk of the substantive content);
// H1 is just the hero heading area (most of the "opening" content already
// lives in the separate answer-first block, so it needs little of its own);
// H3s are sub-points nested under an H2 (minor by definition). Heading level
// is the only "how important is this section" signal the blueprint actually
// gives us, so it's the weighting proxy.
const SECTION_LEVEL_WEIGHT = { h1: 0.6, h2: 1.3, h3: 0.8 };

function levelWeight(level) {
  return SECTION_LEVEL_WEIGHT[level] || 1;
}

// Strips an accidental ``` or ```html/```json fence — same defensive
// pattern as plannerAgent.js/readSite.js/pagePlanner.js.
function stripCodeFence(text) {
  return text
    .trim()
    .replace(/^```(?:html|json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
}

// One line appended to every content-generation prompt below (first-write
// AND regenerate) — an em-dash mid-sentence is one of the most common
// "this was written by AI" tells, and models ignore a single house-style
// instruction often enough that this alone isn't trusted (see
// stripEmDashes() below, the actual safety net).
const NO_EM_DASH_INSTRUCTION =
  'Do NOT use em-dashes (—) or en-dashes (–). Use commas, periods, colons, or parentheses instead. Write in a natural, human style.';

// Pages are English only. Enforced in code too: streamClaudeText() rejects
// (and so retries) any response with non-Latin script other than words that
// appear exactly in the company data, and converts any lakh/crore figure to
// international format.
// The only figures a page may contain: those in the company data and the
// verified stats (the same claim shapes seoValidation.js checks: amounts,
// prices, percentages, counts, "N years", "since YYYY").
const MAX_ALLOWED_NUMBERS = 40;
export function allowedNumbers(companyData, stats) {
  const fromCompany = extractClaims(String(companyData || '').replace(/<[^>]+>/g, ' '));
  const fromStats = (Array.isArray(stats) ? stats : []).map((s) => s?.displayValue || s?.value).filter(Boolean);
  return [...new Set([...fromStats, ...fromCompany])].slice(0, MAX_ALLOWED_NUMBERS);
}
export function numbersRule(companyData, stats) {
  const allowed = allowedNumbers(companyData, stats);
  const list = allowed.length
    ? `The only figures you may use are these, exactly as written: ${allowed.join('; ')}.`
    : 'There are no figures you may use.';
  return `${list} Do not invent, estimate or round any other amount, price, percentage, count or number of years (no made-up examples like "₹50 million" or "$18"); if a figure would help and isn't allowed, say it in words without a number.`;
}

const ENGLISH_INSTRUCTION =
  'Write everything in English only: no Hindi or any other language or script. The only exception is a brand or scheme name copied exactly as it is written in the company data above. Use international number formats (thousand, million, billion, trillion), never lakh or crore.';

// Safety net for the instruction above — models sometimes ignore a style
// rule buried in a long prompt, so every piece of generated prose is run
// through this before being stored/returned, regardless of what the prompt
// asked for. Deliberately simple, per this feature's own "keep it simple
// and safe" spec: em-dashes are just never a valid character in shipped
// content, so every occurrence (spaced or not) becomes a comma; a numeric
// en-dash range (e.g. "10–20") becomes "10 to 20" since that reads as
// genuinely natural rather than just punctuation removal; any other
// leftover en-dash falls back to the same comma treatment as em-dashes.
// Safe to run on raw HTML strings — em-dash/en-dash are never part of tag
// or attribute syntax, so this can't corrupt markup.
function stripEmDashes(text) {
  if (!text) return text;
  return text
    .replace(/\s*—\s*/g, ', ')
    .replace(/(\d)\s*–\s*(\d)/g, '$1 to $2')
    .replace(/\s*–\s*/g, ', ')
    .replace(/\s*,\s*,\s*/g, ', '); // collapses a double-comma if two dash-like runs landed back to back
}

// Name kept as-is (every call site in this file calls it by this name) even
// though it now routes through aiProvider.js and may run on either provider
// depending on the caller's aiConfig — renaming it would touch every call
// site below for no behavioral benefit. `aiConfig` (optional — { provider,
// model, generateTextImpl }) is normally a project's persisted
// ai_provider/ai_model, threaded down from writePageContent()/
// regeneratePiece() below. `stage` is a short label for aiProvider.js's log
// line, distinct per call site so the log genuinely tells generation apart
// from regeneration and FAQ apart from body sections.
// A response containing non-Latin script (e.g. Devanagari) throws, so
// callWithRetry() retries it once and then treats the piece as failed —
// except non-Latin words that appear exactly in `companyData` (the client's
// own brand or scheme names). Any lakh/crore figure left in an accepted
// response is converted to international format (6.5 crore -> 65 million).
async function streamClaudeText(prompt, aiConfig, stage, companyData = '') {
  const callAi = aiConfig?.generateTextImpl || generateText;
  const text = await callAi({ prompt, maxTokens: MAX_TOKENS, provider: aiConfig?.provider, model: aiConfig?.model, stage, cacheKey: aiConfig?.cacheKey, cacheParts: splitCacheParts(prompt) });
  if (htmlHasNonLatinScript(text, { allowedText: companyData })) throw new Error('response contains non-English (non-Latin) text');
  return toInternationalNumbers(text);
}

// Prompt-cache boundaries (see buildSharedPagePrefix()): after the shared
// page prefix (every writing call of a page), and for body sections after
// the section rules too (every section of a page). aiProvider.js puts an
// explicit cache breakpoint at the end of each part but the last. A prompt
// without the markers (e.g. a regeneration) comes back as one part.
const SHARED_PREFIX_END = 'TASK FOR THIS CALL\n';
const SECTION_RULES_END = '\n\nLength budget for THIS section';
export function splitCacheParts(prompt) {
  const text = String(prompt || '');
  const a = text.indexOf(SHARED_PREFIX_END);
  if (a < 0) return [text];
  const cut1 = a + SHARED_PREFIX_END.length;
  const b = text.indexOf(SECTION_RULES_END, cut1);
  if (b < 0) return [text.slice(0, cut1), text.slice(cut1)];
  return [text.slice(0, cut1), text.slice(cut1, b), text.slice(b)];
}

// One retry, never throws — the caller decides what to do with a failure
// (an error marker + continue, per this step's resilience requirement,
// unlike pagePlanner.js which deliberately throws on a bad blueprint).
async function callWithRetry(label, fn) {
  for (let attempt = 0; attempt <= SECTION_RETRIES; attempt++) {
    try {
      if (attempt > 0) console.log(`${LOG} retrying ${label} (attempt ${attempt + 1}/${SECTION_RETRIES + 1})`);
      const text = await fn();
      return { text, error: null };
    } catch (err) {
      const willRetry = attempt < SECTION_RETRIES;
      console.error(`${LOG} ${label} failed${willRetry ? ' — will retry' : ' — giving up after retry'}:`, err);
      if (!willRetry) return { text: null, error: err.message };
    }
  }
}

function countWords(html) {
  if (!html) return 0;
  return html
    .replace(/<[^>]+>/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
}

function extractStatMarkers(html) {
  if (!html) return [];
  return [...html.matchAll(/\[STAT:\s*([^\]]+)\]/g)].map((m) => m[1].trim());
}

// Every real, known route on this site — "/" (the homepage) plus whatever
// siteProfile.existingPages lists. The single source of truth both
// validInternalLinks() and normalizeActionPath() check against, so a link
// can never be "valid" in one place and "invalid" in the other.
function buildValidPathSet(siteProfile) {
  return new Set(['/', ...linkablePages(siteProfile).map((p) => p.path)]);
}

// Defensive use of siteProfile: blueprint.internalLinks was resolved against
// siteProfile.existingPages back in step 3 (pagePlanner.js), but time may
// have passed since — re-validate here rather than trusting a link is still
// real, same "don't trust a prior step's output blindly" principle as this
// codebase's other pipeline gates (e.g. github_sync's commit poll).
function validInternalLinks(blueprintLinks, validPaths) {
  const links = Array.isArray(blueprintLinks) ? blueprintLinks : [];
  const valid = links.filter((l) => validPaths.has(l?.toPath));
  if (valid.length < links.length) {
    console.log(`${LOG} dropped ${links.length - valid.length} internal link(s) no longer present in the site profile`);
  }
  return valid;
}

// pagePlanner.js's blueprint.cta.primaryAction is an unconstrained free-text
// string — confirmed in testing it can come back as a real route, a button
// label, or a page anchor like "#contact" that doesn't correspond to any
// actual route. Internal links must always be real /-prefixed route paths,
// never anchors, so anything not found in validPaths falls back to the
// homepage rather than being passed through as-is.
function normalizeActionPath(rawPath, validPaths) {
  if (typeof rawPath === 'string' && validPaths.has(rawPath)) return rawPath;
  if (rawPath) console.log(`${LOG} CTA primaryAction "${rawPath}" is not a real route — falling back to "/"`);
  return '/';
}

// The planner's short reader question for the CTA under the sidebar TOC
// (pageLayout.js buildAsideCtaHtml). Used as a button label, so it must be a
// single short question; anything else is dropped (the headline is used).
export function ctaPrompt(raw) {
  const s = stripEmDashes(String(raw || '')).replace(/\s+/g, ' ').replace(/^["'\s]+|["'\s]+$/g, '').trim();
  return s.length >= 10 && s.length <= 90 && s.endsWith('?') && !/[<>]/.test(s) ? s : null;
}

// ---- Verified contact destination (every CTA variant) ----
//
// The single rule set for where a CTA (end-of-article, floating, interactive
// answers) sends the visitor: the website's verified contact page. Applied
// per publish (publishEntry.js withContactDestination), so saved pages are
// corrected on re-render without regenerating their content.
//  1. Contact pages the site itself links to whose PATH is a contact path.
//  2. Otherwise common contact paths, then linked pages whose link text is
//     only a contact phrase ("Contact us", "Get in touch" — not "Contact
//     Research"). Both must also differ from the homepage HTML (a
//     single-page app answers 200 for any path) and mention contact.
//  3. Verified = same site, HTTP 2xx after redirects, and not the homepage.
//  4. No contact page at all → the homepage's own enquiry FORM section, as
//     "/#id" (findHomepageFormAnchor). Never the bare homepage.
// Nothing verifiable → { path: null }: the CTA keeps its text but has no
// link (never the homepage), and the reason is logged by the caller.
const CONTACT_PATH_RE = /(^|\/)(contact(-us)?|get-in-touch|enquir(y|e)|inquir(y|e))(\.html?)?\/?$/i;
const CONTACT_TITLE_RE = /^\s*(contact(\s+(us|me|sales|the team))?|get in touch|talk to us|enquire(\s+now)?|enquiry|inquire(\s+now)?|inquiry)\s*[.!]?\s*$/i;
const COMMON_CONTACT_PATHS = ['/contact', '/contact-us', '/contact.html', '/contact-us.html', '/get-in-touch'];
const CONTACT_CACHE_TTL_MS = 10 * 60 * 1000;
const contactCache = new Map();

function sameSite(a, b) {
  const strip = (h) => h.replace(/^www\./i, '').toLowerCase();
  return strip(a) === strip(b);
}

export function contactCandidates(siteProfile) {
  const pages = (Array.isArray(siteProfile?.existingPages) ? siteProfile.existingPages : []).filter(
    (p) => typeof p?.path === 'string' && p.path.startsWith('/') && !p.path.startsWith('//') && p.path !== '/'
  );
  const linked = [...new Set(pages.filter((p) => CONTACT_PATH_RE.test(p.path.split(/[?#]/)[0])).map((p) => p.path))];
  const guessed = COMMON_CONTACT_PATHS.filter((p) => !linked.includes(p));
  const titled = [...new Set(pages.filter((p) => CONTACT_TITLE_RE.test(p.title || '')).map((p) => p.path))].filter((p) => !linked.includes(p) && !guessed.includes(p));
  return { linked, guessed, titled };
}

async function fetchPage(url, fetchImpl) {
  try {
    const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'PSEO-Agent-LinkCheck/1.0' } });
    const html = res.ok ? await res.text() : '';
    return { ok: res.ok, status: res.status, finalUrl: res.url || url, html };
  } catch (err) {
    return { ok: false, status: 0, finalUrl: url, html: '', error: err.message };
  }
}

// The id to link to for a contact/enquiry form that lives on the homepage
// (sites with no separate contact page). Only a real enquiry form counts —
// at least two fields, one of them a message or phone/email field — never a
// search box or a one-field newsletter signup, and never a form inside a
// popup template (not reachable by an anchor). Candidate ids are the form's
// own id and its ancestors' ids, nearest first; an id the page itself links
// to ("#id") wins, otherwise the nearest contact-looking id. Null if none.
const FORM_ANCHOR_ID_RE = /contact|enquir|inquir|quote|touch|form/i;
export function findHomepageFormAnchor(html) {
  if (!html || !/<form\b/i.test(html)) return null;
  const $ = cheerio.load(html);
  const linked = new Set($('a[href]').map((_, a) => (($(a).attr('href') || '').match(/^\/?#([^#?\s]+)$/) || [])[1]).get().filter(Boolean));
  let fallback = null;
  for (const form of $('form').toArray()) {
    const $f = $(form);
    const meta = `${$f.attr('name') || ''} ${$f.attr('aria-label') || ''} ${$f.attr('action') || ''} ${$f.attr('role') || ''}`;
    if (/search|newsletter|subscribe|popup/i.test(meta) || $f.find('input[type="search"]').length) continue;
    if ($f.closest('[data-elementor-type="popup"], .elementor-location-popup, [role="dialog"], .modal').length) continue;
    const fields = $f.find('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea, select');
    if (fields.length < 2 || !$f.find('textarea, input[type="email"], input[type="tel"]').length) continue;
    const ids = [$f, ...$f.parents().toArray().map((p) => $(p))].map((el) => el.attr('id')).filter((id) => id && /^[A-Za-z][\w-]*$/.test(id));
    const hit = ids.find((id) => linked.has(id));
    if (hit) return hit;
    fallback ||= ids.find((id) => FORM_ANCHOR_ID_RE.test(id)) || null;
  }
  return fallback;
}

// "example.com", "www.example.com" and "app.example.com" are the same site;
// any other domain (social links, partners) is not.
function sameRegistrableDomain(host, siteHost) {
  const base = String(siteHost).toLowerCase().replace(/^www\./, '');
  const h = String(host).toLowerCase();
  return h === base || h.endsWith(`.${base}`);
}

const SIGNUP_TEXT_RE = /\b(get started|sign ?up|start (?:your |a )?free trial|start free|try (?:it )?(?:for )?free|create (?:an |your )?account|book a demo|request a demo|get a demo)\b/i;
const LOGIN_TEXT_RE = /\b(sign ?in|log ?in)\b|\/login\b|\/signin\b/i;

// Sign-up / demo buttons in the site's captured header, nav and footer, in
// page order, https and on the site's own domain only. `label` is the
// site's own wording (e.g. "Get started"), used as the CTA button text.
export function findSignupLinks(siteProfile, origin) {
  const ch = siteProfile?.externalChrome || {};
  const html = [ch.headerHtml, ch.navHtml, ch.footerHtml].filter(Boolean).join('\n');
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = m[2].replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    if (!SIGNUP_TEXT_RE.test(label) || LOGIN_TEXT_RE.test(label) || LOGIN_TEXT_RE.test(m[1])) continue;
    let url;
    try {
      url = new URL(m[1], origin);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || !sameRegistrableDomain(url.hostname, origin.hostname)) continue;
    if (url.hostname.replace(/^www\./, '') === origin.hostname.replace(/^www\./, '') && (url.pathname === '/' || url.pathname === '')) continue;
    if (!out.some((l) => l.url === url.toString())) out.push({ url: url.toString(), label: label.length <= 30 ? label : 'Get started' });
  }
  return out;
}

export async function resolveContactDestination({ siteUrl, siteProfile, fetchImpl = fetch, useCache = true }) {
  let origin;
  try {
    origin = new URL(siteUrl);
  } catch {
    return { path: null, verified: false, reason: 'project has no valid website URL' };
  }
  const key = origin.origin;
  const hit = useCache && contactCache.get(key);
  if (hit && Date.now() - hit.at < CONTACT_CACHE_TTL_MS) return hit.result;

  const { linked, guessed, titled } = contactCandidates(siteProfile);
  let homeHtml = null;
  let result = null;
  for (const [source, paths] of [['site link', linked], ['common path', guessed], ['site link text', titled]]) {
    for (const path of paths) {
      const page = await fetchPage(new URL(path, origin).toString(), fetchImpl);
      const final = new URL(page.finalUrl);
      if (!page.ok || !sameSite(final.hostname, origin.hostname) || final.pathname === '/' || final.pathname === '') continue;
      if (source !== 'site link') {
        if (homeHtml === null) homeHtml = (await fetchPage(origin.toString(), fetchImpl)).html;
        if (!page.html || page.html === homeHtml || !/contact|get in touch|enquir|inquir/i.test(page.html)) continue;
      }
      result = { path: final.pathname + final.search, verified: true, source, checkedUrl: final.toString() };
      break;
    }
    if (result) break;
  }
  if (!result) {
    const home = await fetchPage(origin.toString(), fetchImpl);
    const anchor = home.ok ? findHomepageFormAnchor(home.html) : null;
    if (anchor) result = { path: `/#${anchor}`, verified: true, source: 'homepage form', checkedUrl: `${origin.origin}/#${anchor}` };
  }
  if (!result) {
    // Product (SaaS) sites often have no contact page or form: their main
    // action is the header's sign-up button, usually on their own app
    // subdomain (app.quickicp.com/signup). Only that site's own domain.
    for (const link of findSignupLinks(siteProfile, origin)) {
      const page = await fetchPage(link.url, fetchImpl);
      if (!page.ok || !sameRegistrableDomain(new URL(page.finalUrl).hostname, origin.hostname)) continue;
      result = { path: link.url, verified: true, source: 'site sign-up button', label: link.label, checkedUrl: page.finalUrl };
      break;
    }
  }
  if (!result) result = { path: null, verified: false, reason: `no contact page, homepage contact form or sign-up button could be verified on ${origin.hostname} (checked ${linked.length + titled.length} linked and ${guessed.length} common path(s))` };
  contactCache.set(key, { at: Date.now(), result });
  return result;
}

// Resource-Based CTA feature, Phase 2. Every real, known resource URL for
// this project — the single source of truth resourceCta is re-validated
// against below, same "never trust the blueprint's own claim" principle as
// buildValidPathSet()/normalizeActionPath() above for internal links/CTA
// paths. Built from the project's ALREADY-crawled, ALREADY-stored
// resource_map (Phase 1) — never re-derived, never re-crawled here.
export function buildValidResourceUrlSet(resourceMap) {
  return new Set((Array.isArray(resourceMap) ? resourceMap : []).map((r) => r?.url).filter(Boolean));
}

// pagePlanner.js's blueprint.resourceCta is Claude's own claim about which
// resource matched and what its url/title are — NEVER trusted blindly. The
// url must exist EXACTLY (byte-for-byte) in the project's real resource_map;
// anything else (an invented resource, a subtly altered URL, a URL that was
// removed from the map since planning, or resourceCta being absent/
// malformed entirely) degrades to null. This is the hard gate that makes
// "an invalid/hallucinated URL must never reach the renderer" true — it does
// not merely trust a prompt instruction.
export function validateResourceCta(resourceCta, validResourceUrls) {
  if (!resourceCta || typeof resourceCta !== 'object') return null;
  const url = typeof resourceCta.url === 'string' ? resourceCta.url : null;
  const title = typeof resourceCta.title === 'string' && resourceCta.title.trim() ? resourceCta.title.trim() : null;
  if (!url || !title || !validResourceUrls.has(url)) {
    if (url || title) {
      console.log(`${LOG} dropped resourceCta — url "${url}" not found in the project's real resource_map (or title missing)`);
    }
    return null;
  }
  return {
    title,
    url,
    relevanceReason: typeof resourceCta.relevanceReason === 'string' ? stripEmDashes(resourceCta.relevanceReason) : null,
  };
}

// Shared by both buildSectionPrompt() and buildFaqAnswerPrompt() — same
// real-links-only, no-anchors instruction either way.
function formatInternalLinksBlock(internalLinks) {
  return internalLinks.length
    ? internalLinks.map((l) => `- ${l.toPath} — suggested anchor text: "${l.anchorText}"${l.rationale ? ` (${l.rationale})` : ''}`).join('\n')
    : 'None available for this page.';
}

// Fed back in only on a forced revision (publishEntry.js's hard validation
// gate) — see pagePlanner.js's identical helper for why. Empty/absent on a
// normal first attempt.
function formatRevisionNotesBlock(revisionNotes) {
  if (!Array.isArray(revisionNotes) || !revisionNotes.length) return '';
  return `\nIMPORTANT — this page is being REVISED after a previous attempt failed quality review. Specifically fix these problems this time:\n${revisionNotes.map((n) => `- ${n}`).join('\n')}\n`;
}

// Verified statistics (pageStats.js: searched, then checked on the source
// page). When present they are the ONLY statistics a prompt may use, each
// marked [S1]..[Sn] for the renderers to link; when absent every prompt keeps
// its original [STAT: ...] placeholder rule unchanged.
// `usedIds`: stats an earlier part of the page already cited, so each one
// appears at most once per page.
function formatStatsBlock(stats, usedIds = []) {
  if (!Array.isArray(stats) || !stats.length) return '';
  const used = new Set(usedIds.map((id) => String(id).toLowerCase()));
  const lines = stats.map(
    (s) =>
      `[${String(s.id).toUpperCase()}] ${s.displayValue || s.value} — ${s.label}${s.publishedDate ? ` (${s.publishedDate})` : ''}${used.has(String(s.id).toLowerCase()) ? ' — ALREADY USED earlier on the page, do not use again' : ''}\n    ${s.series ? `Verified data series (drawn as a chart on the page; you may mention these points too): ${s.sentence}` : `Source sentence: "${s.sentence}"`}`
  );
  return `\nVerified statistics (checked against their sources; the ONLY statistics this page may use):\n${lines.join('\n')}\n`;
}

// The stats the planner assigned to this outline entry (pagePlanner.js
// normalizeOutlineStats()) — mandatory for this section, not optional.
function formatPlannedStats(section, stats) {
  const byId = new Map((Array.isArray(stats) ? stats : []).map((s) => [String(s.id).toLowerCase(), s]));
  const planned = (Array.isArray(section?.stats) ? section.stats : []).map((id) => byId.get(String(id).toLowerCase())).filter(Boolean);
  if (!planned.length) return '';
  return `\n- Planned statistics for THIS section (you MUST use each one here, exactly as given, followed by its marker): ${planned.map((s) => `[${String(s.id).toUpperCase()}] ${s.displayValue || s.value} — ${s.label}`).join('; ')}`;
}

// Every [S1]..[Sn] marker in a piece of written HTML, as lowercase ids.
function statIdsIn(html) {
  return [...String(html || '').matchAll(/\[S(\d{1,2})\]/gi)].map((m) => `s${Number(m[1])}`);
}

const STATS_RULE =
  'Statistics: where one of the verified statistics listed above supports a point in this part of the page, use it. They were checked against their sources, so they take priority over any guidance above that says to avoid statistics or to describe data in general terms. Use each statistic at most once on the whole page (skip any marked ALREADY USED). Write each number exactly as given at the start of its line (same figure, same unit, international format; not the lakh/crore form a source sentence may use) and put its marker, e.g. [S1], immediately after the sentence that uses it. Never use any other number, percentage, amount or count as a statistic (no estimates, no example or illustrative figures) unless it comes from the company data above. If none of the verified statistics fits, write this part without numbers.';

function statsRule(stats, fallback) {
  return Array.isArray(stats) && stats.length ? STATS_RULE : fallback;
}

const TABLE_RULE =
  'If you introduce a table, scorecard, or similar structured schema, every number in it must be one of the verified statistics above (with its [Sn] marker); if there are none, the table must contain no numbers at all (text only). Never output just a header row or column schema with no populated rows — if you cannot fill it, write the equivalent information as prose or a bulleted list instead and skip the table entirely.';

// Banned generic-opener phrasing — the exact "throat-clearing before the
// answer" tells that make a paragraph read as an introduction to the page
// rather than a direct GEO/AEO answer to it. Checked (case-insensitively,
// near the start of the text) in TWO places: this prompt tells the model not
// to write them, and seoValidation.js independently re-checks the actual
// output against the same list — same "instruct AND verify, never trust the
// instruction alone" principle this codebase already applies elsewhere (e.g.
// stripEmDashes() as the safety net for NO_EM_DASH_INSTRUCTION above).
const GENERIC_OPENER_EXAMPLES = [
  'Learning how to...',
  'This guide explains...',
  'In today\'s competitive/fast-paced/evolving...',
  'If you are looking to...',
  'This article will...',
  'Welcome to...',
];

function buildDirectAnswerPrompt({ blueprint, companyData, revisionNotes, stats }) {
  return `You are writing the FIRST PARAGRAPH of a web page's normal article body. This is NOT a separate introduction, lead, standfirst, excerpt, or hook — it is the literal opening paragraph of the page's main content, appearing directly under the H1 and before any other section.

The page's H1 (its primary question, which this paragraph must answer): "${blueprint?.metaTitle || blueprint?.primaryKeyword || 'Not specified'}"
${formatRevisionNotesBlock(revisionNotes)}

Page type: ${blueprint?.pageType || 'Not specified'}
Target keyword: ${blueprint?.primaryKeyword || 'Not specified'}

The angle this answer should draw on (from the page's blueprint):
${blueprint?.answerFirst || 'The single sharpest, most compelling idea behind this page.'}

Company data (never invent facts beyond this):
${companyData || 'None provided'}

OPENING REQUIREMENT: start by directly, concisely answering the H1 question above, in approximately ${ANSWER_FIRST_WORD_BUDGET} words (hard ceiling: 80 words, never exceed it). This is written for GEO/AEO: it must be a self-contained answer a search engine or an AI answer tool (ChatGPT, Perplexity, AI Overviews) could cite on its own, useful even with no other context from the rest of the page. Factually grounded in the company data above, using the target keyword naturally. Then expand into one or two sentences of immediate supporting context if there's room within the word budget.

Do NOT begin with generic introductory language. Do NOT write anything resembling: ${GENERIC_OPENER_EXAMPLES.map((e) => `"${e}"`).join(', ')}, or similar throat-clearing. Do not simply repeat the H1 question word-for-word before answering it. Start with the answer itself.

As semantic HTML: one or two <p> tags — no heading tag, no <html>/<body>, no markdown code fences, no commentary before/after.

If a statistic would strengthen this answer, NEVER invent a specific number or source — use neutral attributive phrasing (e.g. "according to industry research") and insert a literal inline marker in this exact format: [STAT: <describe precisely what statistic is needed here>].

${NO_EM_DASH_INSTRUCTION} ${ENGLISH_INSTRUCTION} ${numbersRule(companyData, stats)}

Output ONLY the HTML.`;
}

// Written for the shared content-generation layer (contentWriter.js) so
// every publishing path (WordPress, GitHub, VPS/SFTP) automatically renders
// the same Conclusion — see renderPage.js/staticPageRenderer.js, which all
// render content.conclusion as one final section, after FAQ, immediately
// before the existing CTA section. Deliberately does NOT write a button/
// action phrase itself: the real CTA (with its real button) already
// follows immediately after, so this only needs to be the summarizing
// bridge into it, never a second, duplicate call-to-action.
// ---- Prompt caching (cost control) ----
// Every section, FAQ and conclusion call of one page used to resend the same
// large block (company data, verified stats, internal links, house rules) in
// a different position each time, so none of it could be served from
// OpenAI's prompt cache. Each prompt now starts with ONE identical prefix,
// built only from things that stay the same for the whole page, and puts
// everything that changes per call (this section, earlier sections, word
// budget, stats already used) after it. OpenAI bills a repeated prefix of
// 1,024+ tokens at the cached rate (5-10% of the normal input price). The
// instructions themselves are the same words as before, only reordered.
function buildSharedPagePrefix({ blueprint, companyData, internalLinks, revisionNotes, stats }) {
  return `You are writing one part of a web page. The shared page context comes first; the specific task for this call comes at the end.
${formatRevisionNotesBlock(revisionNotes)}
Page context:
- Page type: ${blueprint?.pageType || 'Not specified'}
- Meta title: ${blueprint?.metaTitle || 'Not specified'}
- Primary keyword: ${blueprint?.primaryKeyword || 'Not specified'}
- Secondary keywords: ${(blueprint?.secondaryKeywords || []).join(', ') || 'None'}
${pageRulesBlock(blueprint?.contentType)}
Company data (never invent facts beyond this):
${companyData || 'None provided'}
${formatStatsBlock(stats)}
Available internal links (use only where the task below allows links, as <a href="toPath">anchor text</a>, always a real "/"-prefixed route path from this list, never a page anchor like "#contact" and never an invented path):
${formatInternalLinksBlock(internalLinks || [])}

House rules for every part of this page:
- ${NO_EM_DASH_INSTRUCTION}
- ${ENGLISH_INSTRUCTION}
- ${numbersRule(companyData, stats)}

TASK FOR THIS CALL
`;
}

// Stats an earlier part of the page already cited, stated after the shared
// prefix (formatStatsBlock() used to mark them inline, which changed the
// prefix on every call). STATS_RULE's "skip any marked ALREADY USED" still
// reads naturally against this line.
function formatUsedStatsLine(stats, usedStatIds) {
  if (!Array.isArray(stats) || !stats.length || !usedStatIds?.length) return '';
  const known = new Set(stats.map((s) => String(s.id).toLowerCase()));
  const used = [...new Set(usedStatIds.map((id) => String(id).toLowerCase()))].filter((id) => known.has(id));
  if (!used.length) return '';
  return `\nStatistics ALREADY USED earlier on the page (do not use these again): ${used.map((id) => `[${id.toUpperCase()}]`).join(', ')}\n`;
}

// Written for the shared content-generation layer (contentWriter.js) so
// every publishing path (WordPress, GitHub, VPS/SFTP) automatically renders
// the same Conclusion — see renderPage.js/staticPageRenderer.js, which all
// render content.conclusion as one final section, after FAQ, immediately
// before the existing CTA section. Deliberately does NOT write a button/
// action phrase itself: the real CTA (with its real button) already
// follows immediately after, so this only needs to be the summarizing
// bridge into it, never a second, duplicate call-to-action.
function buildConclusionPrompt({ blueprint, companyData, internalLinks, revisionNotes, stats, usedStatIds }) {
  return `${buildSharedPagePrefix({ blueprint, companyData, internalLinks, revisionNotes, stats })}
You are writing the CONCLUSION section for the end of the web page's article body — the final piece of reading content before the page's dedicated call-to-action section, which is generated separately and rendered immediately after your text.
${formatUsedStatsLine(stats, usedStatIds)}${stats?.length ? `${STATS_RULE}\n` : ''}
The company's actual offer, for context only (do not restate this as a button or a CTA line yourself — it informs what kind of help you can naturally reference):
${blueprint?.cta?.body || blueprint?.cta?.headline || 'Not specified'}

Write a short conclusion, exactly 2-3 sentences (roughly 50-80 words), that:
1. Summarizes the single most important takeaway of this page, reinforcing the primary keyword/topic above — a reader skimming only this paragraph should understand the article's main point.
2. Then, in one natural closing sentence, connects that takeaway to how the company (using its ACTUAL name and offer from the company data above, never an invented one) can help with this specific topic — written as a bridge into the CTA that follows, not as the CTA itself.

Do NOT:
- Open with generic filler such as "In conclusion," "To sum up," or "In summary" — start directly with the substance.
- Repeat the page's title/H1 word-for-word.
- Include a button, link, or direct-action phrase (e.g. "click here," "get started," "register now," "contact us today," "book a call") — the real CTA button is rendered separately, immediately after this text, and duplicating it here would repeat the same action twice on the page. Do not use any of the internal links above in the conclusion.
- Invent a company name, offer, statistic, or claim not present in the company data above.

As semantic HTML: exactly one or two <p> tags — no heading tag (the "Conclusion" heading itself is rendered separately, not written by you), no <html>/<body>, no markdown code fences, no commentary before/after.

Output ONLY the HTML.`;
}

function buildSectionPrompt({ section, blueprint, companyData, internalLinks, priorSummary, wordBudget, targetRange, revisionNotes, stats, usedStatIds }) {
  const keyPointsBlock =
    Array.isArray(section?.keyPoints) && section.keyPoints.length
      ? section.keyPoints.map((k) => `- ${k}`).join('\n')
      : 'None specified.';

  return `${buildSharedPagePrefix({ blueprint, companyData, internalLinks, revisionNotes, stats })}
You are writing ONE section of the web page's body content. Write only this section's inner HTML — no <h1>/<h2>/<h3> heading tag (the heading is rendered separately), no <html>/<body>/<head>, no JSX, no markdown code fences. Semantic HTML only: <p>, <ul>/<ol>/<li>, <strong>, <em>, etc.

Rules for every body section of this page:
- Keep paragraphs short (2-4 sentences). Use bullet/numbered lists where the key points given below are naturally list-like.
- Weave in the primary/secondary keywords naturally — never keyword-stuff.
- ${statsRule(stats, 'If the data/example requirement given below calls for a statistic, NEVER invent a specific number, percentage, or source URL/citation. Use neutral attributive phrasing (e.g. "according to industry research," "studies of B2B buyers suggest") and insert a literal inline marker in this exact format: [STAT: <describe precisely what statistic/data point is needed here>] — a later step will source and replace it. Do not fabricate a precise figure under any circumstances.')}
- If the data/example requirement given below calls for a real example or case study and the company data above doesn't supply one, describe the KIND of example that belongs here rather than inventing a specific fabricated client, project, or result.
- ${TABLE_RULE}
- Write ONLY reader-facing content. NEVER include internal editorial, production, or review instructions in the output — for example, never write anything resembling "before publication, require review by...", "provide this framework as a downloadable checklist", "from the content team", or "the writer/editor should...". If the section guidance mentions a review step, a downloadable asset, or an internal process, either turn it into genuine reader-facing prose (e.g. a real CTA offering to request a resource) or omit it entirely — never restate an internal instruction as if it were content.
- Do not claim the reader can download a checklist, guide, or resource from this page. No download mechanism exists here — if you want to reference an additional resource, phrase it as something the reader can ASK FOR or REQUEST (tying it to the page's own contact/CTA path), never "download."
- Internal links: use the available internal links above naturally within the section's prose ONLY if genuinely relevant there — never invent a path not in that list.
- Follow the house rules above (no em-dashes or en-dashes, English only, only the allowed figures).

Length budget for THIS section: approximately ${wordBudget} words. This is a real constraint, not a suggestion — this ${blueprint?.pageType || 'page'} is targeting a ${targetRange.min}-${targetRange.max} word total (hard ceiling: ${targetRange.ceiling} words — never exceed this regardless of page type), and every section running long is exactly why past pages have overshot badly (one recent page came in at ~6,300 words against a much smaller target). Stay close to this section's budget; do not pad with restated points or filler.
${formatUsedStatsLine(stats, usedStatIds)}
Sections already written before this one — do not repeat their content, build on them, and keep the page flowing coherently as one piece:
${priorSummary || 'This is the first section after the answer-first opening.'}

This section to write:
- Heading: "${section?.heading}" (level: ${section?.level})
- Purpose: ${section?.purpose || 'Not specified'}
- Key points to cover:
${keyPointsBlock}
- Data/example requirement: ${section?.dataOrExample || 'None specified for this section.'}${formatPlannedStats(section, stats)}


Output ONLY this section's inner HTML — no prose commentary, no code fences, no heading tag.`;
}

// One question per call, plain HTML out — deliberately NOT a batched JSON
// array anymore. Confirmed in real testing: a single batched call returning
// a JSON array of all answers is a genuine fragility source (one malformed
// array — "Expected ',' or ']' after array element" — poisoned every answer
// with the same error string, which then also leaked into the FAQPage
// JSON-LD, i.e. a page that would have shipped broken). Per-question plain
// text has no array-level JSON to break in the first place, and matches the
// same reliable pattern already used for section bodies and the
// answer-first block (stripCodeFence(), no JSON.parse at all).
function buildFaqAnswerPrompt({ faqItem, blueprint, companyData, internalLinks, revisionNotes, stats, usedStatIds }) {
  return `${buildSharedPagePrefix({ blueprint, companyData, internalLinks, revisionNotes, stats })}
You are writing the answer to ONE frequently-asked question for the web page about "${blueprint?.primaryKeyword || blueprint?.metaTitle || 'this topic'}".
${formatUsedStatsLine(stats, usedStatIds)}
Question: ${faqItem?.question}
Guidance: ${faqItem?.answerGuidance || 'Answer directly and concisely.'}

Write a concise, 2-3 sentence answer as semantic HTML (a single <p>, or a short <ul> if genuinely list-like) — snippet/voice-answer friendly, answering the question directly in the first sentence. ${statsRule(stats, "Never invent a specific statistic/figure/source URL — use neutral attributive phrasing and an inline [STAT: <what's needed>] marker if a stat is genuinely needed (same rule as the rest of the page).")}

Internal links: use the available internal links above naturally ONLY if genuinely relevant to this specific answer.

Follow the house rules above (no em-dashes or en-dashes, English only, only the allowed figures).

Output ONLY the HTML for this answer — no prose commentary, no code fences, no JSON, no restating the question.`;
}

// The single authoritative FAQ source is blueprint.faq, written by its own
// dedicated per-question loop below — never content.sections. Confirmed root
// cause of a real production duplicate-FAQ bug: pagePlanner.js's outline
// occasionally ALSO includes an entry shaped like an FAQ section (e.g.
// "Frequently Asked Questions About X"), which this file's own section-
// writing loop would then write as a normal body section, producing a
// SECOND "Frequently Asked Questions" heading once the renderer also renders
// the real content.faq array. Fixed at the SOURCE, not just in a renderer's
// own filter: an FAQ-shaped (or stray H1-level — see below) outline entry is
// dropped here, before writing even starts, so no AI call is ever spent
// writing a section that would just be thrown away, and BOTH renderers
// (renderPage.js, staticPageRenderer.js) are protected regardless of
// whether either one remembers its own filter. Exported so this is directly
// unit-testable without any AI call — see contentWriter.test.js.
const FAQ_HEADING_RE = /frequently asked questions|^faqs?$/i;

export function filterOutlineSections(outline) {
  const all = Array.isArray(outline) ? outline : [];
  const dropped = [];
  const kept = all.filter((s) => {
    const isFaqHeading = FAQ_HEADING_RE.test((s?.heading || '').trim());
    // H1-level outline entries are also dropped: the page's H1 is
    // blueprint.metaTitle itself (rendered directly by both renderers, see
    // renderPage.js/staticPageRenderer.js), never a body section — an
    // outline entry with level "h1" would otherwise get written as a real
    // second <h1> (or, on the WordPress/static path, silently demoted to an
    // h2 that duplicates the page's own title). New blueprints are
    // instructed never to include one (pagePlanner.js); this is the
    // generation-time safety net for an older/malformed blueprint that still
    // does.
    const isH1Level = s?.level === 'h1';
    if (isFaqHeading || isH1Level) {
      dropped.push({ heading: s?.heading, level: s?.level, reason: isFaqHeading ? 'faq-heading' : 'h1-level' });
      return false;
    }
    return true;
  });
  if (dropped.length) {
    console.log(
      `${LOG} dropped ${dropped.length} outline entr${dropped.length === 1 ? 'y' : 'ies'} before writing — ` +
        dropped.map((d) => `"${d.heading}" (${d.reason})`).join(', ')
    );
  }
  return kept;
}

// Turns a page blueprint (step 3) into full page content, section by
// section — step 4 of the page-generation pipeline (CLAUDE.md §14). Each
// outline section, each FAQ answer, and the answer-first block are all
// their own streaming Claude call (never a plain messages.create(), same
// confirmed-necessary reason as plannerAgent.js/pagePlanner.js) so a long
// overall run never looks hung and one bad piece can't take down the whole
// page. Never throws, and never writes an error string into content either
// (confirmed in real testing that a batched-FAQ parse failure did exactly
// that, leaking into the FAQPage JSON-LD too): a section or the
// answer-first block retries once and then degrades to an inline error
// marker for just that piece; a FAQ answer retries once and then is
// dropped entirely rather than degraded, since a missing FAQ item is
// harmless but a visibly broken one (in prose AND structured data) isn't.
// `revisionNotes` (optional array of strings) — see formatRevisionNotesBlock()
// above; only ever passed on a forced revision after a previous attempt
// failed validation (publishEntry.js's hard validation gate). Folded into
// every piece's own prompt (answer-first, each section, each FAQ answer) so
// a revision actually addresses what failed rather than re-rolling blindly.
// `shouldStop` (optional, default never-stop) — checked at the top of each
// iteration of the section loop and the FAQ loop below, the only two points
// in this function's otherwise-atomic generation chain where interrupting
// between two already-sequential AI calls is safe and cheap. On a positive
// check this THROWS (marked with `.stoppedByUser = true`) rather than
// degrading to a placeholder marker like a genuine per-section failure does
// — a user-requested stop must never be persisted as partial/broken content,
// unlike this function's normal "one bad section doesn't fail the whole
// page" convention. The caller (getContentForEntry(), publishEntry.js) never
// persists generated_content when this function throws, so nothing partial
// is ever saved.
function throwIfStopped(shouldStop) {
  if (shouldStop()) {
    const err = new Error('Content generation stopped by user request');
    err.stoppedByUser = true;
    throw err;
  }
}

// `resourceMap` (optional array, Phase 1's lpb_projects.resource_map) —
// threaded straight through from the project row; used ONLY to
// hard-validate blueprint.resourceCta's url below (validateResourceCta()),
// never to re-derive or re-crawl anything. Omitted/empty means every
// resourceCta gets dropped to null, exactly as if the project had no
// resource page.
// `wordCountTarget` (optional, word-count-selector feature) — an
// already-resolved { min, max, ceiling } object (wordCountTarget.js's
// resolveWordCountTarget(), called once by getContentForEntry()), or
// omitted/null for the original pageType-based default. See
// resolveEffectiveRange() above for exactly how the two combine.
// `stats` (optional): verified statistics from pageStats.js — see formatStatsBlock().
export async function writePageContent({ blueprint, companyData, siteProfile, revisionNotes, aiConfig, shouldStop = () => false, resourceMap, wordCountTarget, stats }) {
  console.log(
    `${LOG} starting — pageType="${blueprint?.pageType}" primaryKeyword="${blueprint?.primaryKeyword}"${revisionNotes?.length ? ` (revision, ${revisionNotes.length} note(s))` : ''}`
  );

  const targetRange = resolveEffectiveRange(blueprint?.pageType, wordCountTarget);
  const { min: targetMin, max: targetMax, ceiling: effectiveCeiling } = targetRange;
  const targetWords = Math.round((targetMin + targetMax) / 2);
  console.log(
    `${LOG} pageType=${blueprint?.pageType || 'unknown'} targetRange=${targetMin}-${targetMax} ceiling=${effectiveCeiling}` +
      (wordCountTarget ? ' (explicit word_count_target)' : ' (default)')
  );

  const validPaths = buildValidPathSet(siteProfile);
  const internalLinks = validInternalLinks(blueprint?.internalLinks, validPaths);

  // No separate opening/answer-first paragraph — removed per explicit client
  // direction: any free-standing paragraph between the H1 and the first H2
  // section is unwanted, regardless of its content. Neither generated nor
  // rendered; both renderPage.js and staticPageRenderer.js were updated the
  // same way, and content.answerFirst is always null going forward. Saves an
  // AI call too. Kept as a null field (not omitted) so any already-saved
  // entry's old value is harmless if ever read.
  const answerFirst = null;

  // See filterOutlineSections() above — drops any FAQ-shaped or stray
  // H1-level outline entry BEFORE writing starts, so it's never generated in
  // the first place (not just filtered out later by a renderer).
  const outline = filterOutlineSections(blueprint?.outline);
  const sections = [];
  const priorSummaryLines = [];
  // Tracks ACTUAL words written so far (not a static pre-plan) so each
  // section's budget adapts to real overshoot/undershoot from the ones
  // before it, rather than every section getting the same fixed number
  // regardless of how earlier sections actually turned out.
  let wordsUsedSoFar = countWords(answerFirst);
  // Verified stats already cited by an earlier piece, so later prompts don't repeat them.
  const usedStatIds = new Set();

  // Fail fast when the AI provider is down: one failed piece still degrades
  // gracefully (placeholder / dropped FAQ), but MAX_CONSECUTIVE_FAILURES in a
  // row (each already retried) stops the whole page instead of grinding
  // through every remaining call against a provider that isn't answering.
  let consecutiveFailures = 0;
  const noteOutcome = (error, label) => {
    consecutiveFailures = error ? consecutiveFailures + 1 : 0;
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      throw new Error(`Content generation stopped: ${consecutiveFailures} pieces in a row failed (last: ${label} — ${error})`);
    }
  };

  for (let i = 0; i < outline.length; i++) {
    throwIfStopped(shouldStop);
    const section = outline[i];
    const remainingSections = outline.slice(i);
    const remainingWeight = remainingSections.reduce((sum, s) => sum + levelWeight(s.level), 0);
    // Bounded by whichever is tighter: the chosen target, or its effective
    // ceiling (targetRange.ceiling, computeCeiling()). Normally the target binds; once
    // actual overshoot pushes wordsUsedSoFar close to the ceiling, the
    // ceiling takes over and squeezes remaining sections harder than the
    // target alone would have.
    const remainingToTarget = Math.max(targetWords - wordsUsedSoFar, 0);
    const remainingToCeiling = Math.max(effectiveCeiling - wordsUsedSoFar, 0);
    const remainingBudget = Math.min(remainingToTarget, remainingToCeiling);
    const ceilingBound = remainingToCeiling < remainingToTarget;
    const wordBudget = Math.max(
      Math.round((remainingWeight > 0 ? remainingBudget / remainingWeight : remainingBudget) * levelWeight(section.level)),
      MIN_SECTION_WORD_BUDGET
    );

    console.log(
      `${LOG} writing section ${i + 1}/${outline.length}: "${section?.heading}" (budget ~${wordBudget} words${ceilingBound ? ', ceiling-bound' : ''})`
    );
    const attempt = await callWithRetry(`section "${section?.heading}"`, () =>
      streamClaudeText(
        buildSectionPrompt({
          section,
          blueprint,
          companyData,
          internalLinks,
          priorSummary: priorSummaryLines.join('\n'),
          wordBudget,
          targetRange,
          revisionNotes,
          stats,
          usedStatIds: [...usedStatIds],
        }),
        aiConfig,
        'content-writing',
        companyData
      )
    );

    const bodyHtml = attempt.error
      ? `<p><em>[Content generation failed for this section: ${attempt.error} — please regenerate.]</em></p>`
      : stripEmDashes(stripCodeFence(attempt.text));
    console.log(
      attempt.error
        ? `${LOG} section ${i + 1}/${outline.length} "${section?.heading}" FAILED after retry: ${attempt.error}`
        : `${LOG} section ${i + 1}/${outline.length} "${section?.heading}" done — ${bodyHtml.length} chars`
    );
    noteOutcome(attempt.error, `section "${section?.heading}"`);

    sections.push({ heading: section?.heading, level: section?.level, bodyHtml });
    for (const id of statIdsIn(bodyHtml)) usedStatIds.add(id);
    priorSummaryLines.push(`- ${section?.heading} (${section?.level}): ${section?.purpose || 'no purpose specified'}`);
    wordsUsedSoFar += countWords(bodyHtml);
  }

  const faqItems = Array.isArray(blueprint?.faq) ? blueprint.faq : [];
  const faq = [];
  if (faqItems.length) {
    // FAQ answers were previously generated with NO word-budget awareness at
    // all — confirmed root cause of pages landing well over the 1,000-1,200
    // target (a real one, e.g. wordCountEstimate=2452) even after
    // answerFirst+sections alone were correctly budgeted: several short FAQ
    // answers add up, and nothing here ever counted against the ceiling.
    // Continues the SAME running wordsUsedSoFar/remaining-to-ceiling budget
    // the section loop above used, so the FAQ section is squeezed exactly
    // as hard as an overshooting section loop already leaves room for.
    console.log(`${LOG} writing FAQ section — ${faqItems.length} questions, one call per question (continuing word budget, used so far=${wordsUsedSoFar})`);
    for (let i = 0; i < faqItems.length; i++) {
      throwIfStopped(shouldStop);
      const faqItem = faqItems[i];
      const remainingFaqItems = faqItems.length - i;
      const remainingToCeiling = Math.max(effectiveCeiling - wordsUsedSoFar, 0);
      const faqWordBudget = Math.max(Math.round(remainingToCeiling / remainingFaqItems), FAQ_MIN_WORD_BUDGET);

      console.log(`${LOG} writing FAQ answer ${i + 1}/${faqItems.length}: "${faqItem?.question}" (budget ~${faqWordBudget} words)`);
      const attempt = await callWithRetry(`FAQ answer "${faqItem?.question}"`, () =>
        streamClaudeText(
          buildFaqAnswerPrompt({ faqItem, blueprint, companyData, internalLinks, revisionNotes, wordBudget: faqWordBudget, stats, usedStatIds: [...usedStatIds] }),
          aiConfig,
          'faq-generation',
          companyData
        )
      );
      noteOutcome(attempt.error, `FAQ answer "${faqItem?.question}"`);
      if (attempt.error) {
        // Never write a generation-error string into content — it would
        // land in both the rendered FAQ AND the FAQPage JSON-LD (confirmed
        // this exact failure mode shipped broken in real testing). A page
        // with fewer good FAQs beats one with visible error strings in it,
        // so this question is dropped entirely rather than degraded.
        console.error(`${LOG} FAQ answer ${i + 1}/${faqItems.length} FAILED after retry — dropping this question: ${attempt.error}`);
        continue;
      }
      const answerHtml = stripEmDashes(stripCodeFence(attempt.text));
      faq.push({ question: faqItem?.question, answerHtml });
      for (const id of statIdsIn(answerHtml)) usedStatIds.add(id);
      wordsUsedSoFar += countWords(answerHtml);
    }
    console.log(`${LOG} FAQ section done — ${faq.length}/${faqItems.length} answers generated — total words used so far=${wordsUsedSoFar}`);
  } else {
    console.log(`${LOG} no FAQ items in blueprint — skipping FAQ generation`);
  }

  // Conclusion — one final, short wrap-up section rendered after FAQ and
  // immediately before the CTA (see renderPage.js/staticPageRenderer.js) —
  // shared across every publishing path since it's generated once, here, in
  // the same content-generation layer as everything else. Same
  // retry-once-then-degrade convention as a body section (not the FAQ
  // loop's drop-on-failure): the requirement is that every page ends with a
  // Conclusion, so a failed attempt still leaves a visibly-marked
  // placeholder rather than silently omitting the section.
  throwIfStopped(shouldStop);
  console.log(`${LOG} writing conclusion (budget ~${CONCLUSION_WORD_BUDGET} words)`);
  const conclusionAttempt = await callWithRetry('conclusion', () =>
    streamClaudeText(buildConclusionPrompt({ blueprint, companyData, internalLinks, revisionNotes, stats, usedStatIds: [...usedStatIds] }), aiConfig, 'conclusion-generation', companyData)
  );
  const conclusionBodyHtml = conclusionAttempt.error
    ? `<p><em>[Content generation failed for the conclusion: ${conclusionAttempt.error} — please regenerate.]</em></p>`
    : stripEmDashes(stripCodeFence(conclusionAttempt.text));
  console.log(
    conclusionAttempt.error
      ? `${LOG} conclusion FAILED after retry: ${conclusionAttempt.error}`
      : `${LOG} conclusion done — ${conclusionBodyHtml.length} chars`
  );
  const conclusion = { headline: 'Conclusion', bodyHtml: conclusionBodyHtml };
  wordsUsedSoFar += countWords(conclusionBodyHtml);

  // Meta/CTA carried through from the blueprint unchanged (just reshaped to
  // the output field names/HTML wrapping below) — no Claude call needed for
  // either, per the task spec.
  const meta = {
    title: blueprint?.metaTitle || null,
    description: blueprint?.metaDescription || null,
    primaryKeyword: blueprint?.primaryKeyword || null,
    secondaryKeywords: Array.isArray(blueprint?.secondaryKeywords) ? blueprint.secondaryKeywords : [],
  };
  // headline/body/downloadOffer come straight from pagePlanner.js's blueprint
  // (a Claude JSON response) and ship as final content unchanged otherwise —
  // stripEmDashes() here is the only post-processing pass they get, same
  // safety net as every other generated prose field on this page.
  const cta = {
    headline: stripEmDashes(blueprint?.cta?.headline) || null,
    bodyHtml: blueprint?.cta?.body ? `<p>${stripEmDashes(blueprint.cta.body)}</p>` : null,
    primaryActionPath: normalizeActionPath(blueprint?.cta?.primaryAction, validPaths),
    downloadOffer: stripEmDashes(blueprint?.cta?.downloadOffer) || null,
    prompt: ctaPrompt(blueprint?.cta?.prompt),
  };

  // Resource-Based CTA feature, Phase 2. blueprint.resourceCta is Claude's
  // own claim (pagePlanner.js) — validateResourceCta() is the hard gate:
  // its url must exist exactly in this project's real resource_map, or the
  // whole thing drops to null. This is the ONLY place resourceCta is
  // trusted to leave a "planner claim" and become "final content" — never
  // the renderer, never the blueprint alone.
  const validResourceUrls = buildValidResourceUrlSet(resourceMap);
  const resourceCta = validateResourceCta(blueprint?.resourceCta, validResourceUrls);

  const allHtml = [answerFirst, ...sections.map((s) => s.bodyHtml), ...faq.map((f) => f.answerHtml), conclusionBodyHtml];
  const statMarkers = allHtml.flatMap(extractStatMarkers);
  const wordCountEstimate = allHtml.reduce((sum, html) => sum + countWords(html), 0);

  const result = { meta, answerFirst, sections, faq, conclusion, cta, resourceCta, internalLinks, statMarkers, wordCountEstimate };
  console.log(
    `${LOG} done — sections=${sections.length} faq=${faq.length} statMarkers=${statMarkers.length} wordCountEstimate=${wordCountEstimate} resourceCta=${resourceCta ? `"${resourceCta.title}"` : 'null'}`
  );
  return result;
}

function buildRegenerateSectionPrompt({ existing, instruction, blueprint, companyData, internalLinksBlock, stats }) {
  return `You are revising ONE existing section of an already-written web page, per the user's instruction below. Output ONLY the section's revised inner HTML — no <h1>/<h2>/<h3> heading tag (the heading is rendered separately and is not changing), no <html>/<body>, no markdown code fences. Semantic HTML only: <p>, <ul>/<ol>/<li>, <strong>, <em>, <a>.

Page context:
- Page type: ${blueprint?.pageType || 'Not specified'}
- Primary keyword: ${blueprint?.primaryKeyword || 'Not specified'}
- Meta title: ${blueprint?.metaTitle || 'Not specified'}

Company data (never invent facts beyond this):
${companyData || 'None provided'}
${formatStatsBlock(stats)}
This section's heading (unchanged — for context only, do not repeat it in your output): "${existing?.heading || ''}"

Existing content of this section:
${existing?.bodyHtml || '(empty)'}

The user's instruction for this revision:
${instruction}

Available internal links (use naturally ONLY if genuinely relevant, as <a href="toPath">anchor text</a> — always a real "/"-prefixed route from this list, never invent one):
${internalLinksBlock}

Rules:
- Treat the user's instruction as the primary goal of this revision — follow it directly.
- Keep the same voice/tone as the rest of the page; don't restart the topic from scratch unless the instruction asks for that.
- ${statsRule(stats, 'NEVER invent a specific statistic, percentage, or source/citation — use neutral attributive phrasing (e.g. "according to industry research") plus a literal inline [STAT: <describe precisely what\'s needed>] marker if a real stat is genuinely needed.')} Keep any existing [Sn] markers next to the numbers they belong to.
- ${TABLE_RULE}
- ${NO_EM_DASH_INSTRUCTION} ${ENGLISH_INSTRUCTION} ${numbersRule(companyData, stats)}
- Output ONLY the revised inner HTML — no prose commentary, no code fences, no heading tag.`;
}

function buildRegenerateAnswerFirstPrompt({ existing, instruction, blueprint, companyData, stats }) {
  return `You are revising the opening paragraph (the page's normal first body paragraph, a direct GEO/AEO answer to the H1 "${blueprint?.metaTitle || blueprint?.primaryKeyword || 'Not specified'}") of an already-written web page, per the user's instruction below. This is NOT a separate lead/standfirst block — it's the first paragraph of the article body itself.

Company data (never invent facts beyond this):
${companyData || 'None provided'}
${formatStatsBlock(stats)}
Existing opening paragraph:
${existing?.html || '(empty)'}

The user's instruction for this revision:
${instruction}

Rules:
- Keep answering the H1 question directly and concisely (roughly ${ANSWER_FIRST_WORD_BUDGET} words, up to 80, unless the instruction explicitly asks for more length). Do not begin with generic introductory language (${GENERIC_OPENER_EXAMPLES.map((e) => `"${e}"`).join(', ')}, or similar) — start with the answer itself.
- Treat the user's instruction as the primary goal — follow it directly.
- ${statsRule(stats, "NEVER invent a specific statistic/source — use neutral attributive phrasing plus an inline [STAT: <what's needed>] marker if a real stat is genuinely needed.")}
- ${NO_EM_DASH_INSTRUCTION} ${ENGLISH_INSTRUCTION} ${numbersRule(companyData, stats)}
- Output as semantic HTML: one or two <p> tags. No heading tag, no <html>/<body>, no markdown code fences, no commentary before/after. Output ONLY the HTML.`;
}

function buildRegenerateFaqPrompt({ existing, instruction, blueprint, companyData, internalLinksBlock, stats }) {
  return `You are revising the answer to an existing FAQ question on a web page about "${blueprint?.primaryKeyword || blueprint?.metaTitle || 'this topic'}", per the user's instruction below.

Company data (never invent facts beyond this):
${companyData || 'None provided'}
${formatStatsBlock(stats)}
Question (unchanged): ${existing?.question || ''}

Existing answer:
${existing?.answerHtml || '(empty)'}

The user's instruction for this revision:
${instruction}

Available internal links (use naturally ONLY if genuinely relevant, as <a href="toPath">anchor text</a> — always a real "/"-prefixed route from this list, never invent one):
${internalLinksBlock}

Rules:
- Treat the user's instruction as the primary goal — follow it directly.
- Keep it concise and snippet/voice-answer friendly, answering the question directly in the first sentence, unless the instruction explicitly asks for more depth.
- ${statsRule(stats, "NEVER invent a specific statistic/source — use neutral attributive phrasing plus an inline [STAT: <what's needed>] marker if a real stat is genuinely needed.")}
- ${NO_EM_DASH_INSTRUCTION} ${ENGLISH_INSTRUCTION} ${numbersRule(companyData, stats)}
- Output ONLY the revised answer HTML (a <p>, or a short <ul> if genuinely list-like) — no commentary, no code fences, no restating the question.`;
}

function buildRegenerateCtaPrompt({ existing, instruction, blueprint, companyData, stats }) {
  return `You are revising the final call-to-action section of an already-written web page for "${blueprint?.primaryKeyword || blueprint?.metaTitle || 'this topic'}", per the user's instruction below.

Company data (never invent facts beyond this — the CTA must tie to the company's ACTUAL offer, never an invented one):
${companyData || 'None provided'}

Existing headline: ${existing?.headline || '(none)'}
Existing body: ${existing?.bodyHtml || '(none)'}

The user's instruction for this revision:
${instruction}

Rules:
- Treat the user's instruction as the primary goal — follow it directly.
- The button/link itself and any download-offer text are edited separately elsewhere — do not mention a button label or a download in your output, only the headline and body copy.
- NEVER invent a specific statistic/source/offer not present in the company data above.
- ${NO_EM_DASH_INSTRUCTION} ${ENGLISH_INSTRUCTION} ${numbersRule(companyData, stats)}
- Output EXACTLY two lines, nothing else, in this format:
HEADLINE: <the revised headline, plain text, no HTML>
BODY: <the revised body, as a single <p>...</p> HTML string>`;
}

// Parses buildRegenerateCtaPrompt()'s fixed two-line output contract.
// Deliberately not JSON (this codebase's own contentWriter.js already moved
// AWAY from JSON-array output for FAQ answers after a real parse failure
// poisoned every answer at once, see writePageContent() above) — a missing
// or malformed line here just falls back to the existing value for that
// field instead of failing the whole regeneration.
function parseCtaResponse(text, existing) {
  const headlineMatch = text.match(/HEADLINE:\s*(.+)/i);
  const bodyMatch = text.match(/BODY:\s*([\s\S]+)/i);
  return {
    headline: headlineMatch ? headlineMatch[1].trim() : existing?.headline || null,
    bodyHtml: bodyMatch ? bodyMatch[1].trim() : existing?.bodyHtml || null,
  };
}

// Regenerates ONE already-written piece of a page's content — an existing
// section, the answer-first lead, the CTA, or a single FAQ answer — from a
// user-supplied plain-language instruction (e.g. "make this shorter", "add a
// paragraph about pricing"). This is the PSEO page editor's "✨ Rewrite with
// AI" control (CLAUDE.md §14's page-editor section). Deliberately a
// SEPARATE, simpler prompt shape from writePageContent()'s from-scratch
// section generation above: there's no page-wide word budget to allocate or
// "sections written before this one" summary to avoid repeating, because the
// page already exists in full — this only needs the existing piece's own
// text, the user's instruction, and enough page context (primary keyword,
// company data, internal links) to keep the voice/rules consistent with the
// rest of the page. Reuses this file's own streamClaudeText()/
// stripCodeFence()/callWithRetry() rather than a second copy — "reuse the
// content-writer's section-generation approach" per this feature's own spec.
//
// Cheap: exactly ONE Claude call. UNLIKE writePageContent()'s own pieces,
// this throws on failure rather than degrading to an inline error marker —
// first-time generation intentionally lets one bad section through (with a
// visible marker) so a brand-new page isn't blocked by it, but a failed
// REGENERATION here should leave the user's existing, already-published
// content completely untouched rather than silently overwriting it with an
// error string.
// `aiConfig` (optional — { provider, model, generateTextImpl }) is normally a
// project's persisted ai_provider/ai_model, threaded down from
// pseoRoutes.js's POST /regenerate-section. Omitting it falls back to
// aiProvider.js's own env-based default.
// `stats` (optional): the page's saved content.stats, so a rewrite keeps to
// the same verified numbers.
export async function regeneratePiece({ pieceType, existing, instruction, blueprint, companyData, siteProfile, aiConfig, stats }) {
  console.log(`${LOG} regenerating piece — type=${pieceType}`);

  const validPaths = buildValidPathSet(siteProfile);
  const internalLinks = validInternalLinks(blueprint?.internalLinks, validPaths);
  const internalLinksBlock = formatInternalLinksBlock(internalLinks);

  if (pieceType === 'answerFirst') {
    const attempt = await callWithRetry('answer-first regeneration', () =>
      streamClaudeText(buildRegenerateAnswerFirstPrompt({ existing, instruction, blueprint, companyData, stats }), aiConfig, 'answer-first-regeneration', companyData)
    );
    if (attempt.error) throw new Error(attempt.error);
    return { html: stripEmDashes(stripCodeFence(attempt.text)) };
  }

  if (pieceType === 'cta') {
    const attempt = await callWithRetry('CTA regeneration', () =>
      streamClaudeText(buildRegenerateCtaPrompt({ existing, instruction, blueprint, companyData }), aiConfig, 'cta-regeneration', companyData)
    );
    if (attempt.error) throw new Error(attempt.error);
    const parsed = parseCtaResponse(attempt.text, existing);
    return { headline: stripEmDashes(parsed.headline), bodyHtml: stripEmDashes(parsed.bodyHtml) };
  }

  if (pieceType === 'faq') {
    const attempt = await callWithRetry('FAQ answer regeneration', () =>
      streamClaudeText(buildRegenerateFaqPrompt({ existing, instruction, blueprint, companyData, internalLinksBlock, stats }), aiConfig, 'faq-regeneration', companyData)
    );
    if (attempt.error) throw new Error(attempt.error);
    return { answerHtml: stripEmDashes(stripCodeFence(attempt.text)) };
  }

  if (pieceType === 'section') {
    const attempt = await callWithRetry('section regeneration', () =>
      streamClaudeText(buildRegenerateSectionPrompt({ existing, instruction, blueprint, companyData, internalLinksBlock, stats }), aiConfig, 'section-regeneration', companyData)
    );
    if (attempt.error) throw new Error(attempt.error);
    return { bodyHtml: stripEmDashes(stripCodeFence(attempt.text)) };
  }

  throw new Error(`Unknown pieceType "${pieceType}" — expected one of: answerFirst, cta, faq, section`);
}
