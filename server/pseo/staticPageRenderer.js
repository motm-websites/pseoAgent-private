// A deterministic, framework-agnostic HTML renderer for PSEO page content
// (CLAUDE.md §16) — the counterpart to renderPage.js's renderPageTsx(), used
// in exactly two places: (1) an external GitHub publishing target
// (publishers/githubTargetPublisher.js), where the destination repo's own
// framework (Next.js, Jekyll, Hugo, a plain static site, anything) is
// unknown and can't safely be assumed the way renderPageTsx() assumes an
// LPB-generated React app's own conventions; and (2) the "optional preview"
// action (GET /api/pseo/preview/:entryId), so a preview never depends on a
// framework-specific render either. Deliberately NO Claude call — same
// "content is already written, this step is pure assembly" principle as
// renderPageTsx() itself.
//
// Output is one COMPLETE, self-contained HTML document — safe to write
// directly into any repo and safe to render directly in a sandboxed
// <iframe> for preview. Two modes (site-aware PSEO rendering pass):
// - No usable siteProfile.externalChrome (the original, still-default
//   behavior): one inline <style> block, fully self-contained, no external
//   assets, no build step — byte-identical to this file's original output.
// - A usable siteProfile.externalChrome (readSite.js's
//   buildExternalSiteProfile(), for a project with no buildable repo):
//   generated content is wrapped in the site's OWN captured header/footer
//   markup and linked to its OWN stylesheet(s), so the page visually
//   belongs to that site — the VPS/SFTP + GitHub-fallback counterpart to
//   renderPage.js's real component-import mechanism for repo-based targets.
//   Captured HTML is re-sanitized here too (sanitizeCapturedHtml(),
//   websiteSnapshot.js) as a second, defense-in-depth layer on top of
//   capture-time sanitization — never trust captured third-party HTML
//   blindly, even from this codebase's own earlier stage.

import { sanitizeCapturedHtml } from './websiteSnapshot.js';
import { renderShellHead, renderShellWrappers, attrsHtml } from './siteShell.js';
import { sanitizeReferences, referenceLabel, isReferencesHeading, REFERENCES_HEADING } from './sourceClassifier.js';
import { placeImagesInSections } from './imagePlacement.js';
import { renderRelatedPagesHtml } from './relatedPages.js';
import { applyStatCitations, stripStatRefs, renderDataSourcesHtml } from './statCitations.js';
import { exactKeywordOf, displayExactKeyword } from './exactKeyword.js';
import { isDefaultPresentation, hasSidebar, makeHeadingIdFactory, buildTocNavHtml, buildSidebarHtml, buildCtaCardHtml, buildFloatingCtaHtml, wrapWithSidebar, buildLayoutCss, THEME_LINE, THEME_WASH } from './pageLayout.js';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Hard safety net for the <meta name="description"> tag's max length —
// pagePlanner.js instructs Claude to stay within 160 chars and
// seoValidation.js scores a violation, but neither can GUARANTEE the shipped
// tag stays under the limit (an upstream instruction can be ignored; a saved
// entry could also predate this instruction entirely). Truncates at the
// last whole-word boundary at or before the limit — never mid-word — and
// only appends "..." when truncation actually happened, so an
// already-short description is never needlessly altered.
function truncateMetaDescription(text, maxLength) {
  const trimmed = (text || '').trim();
  if (trimmed.length <= maxLength) return trimmed;
  const ellipsis = '...';
  const budget = maxLength - ellipsis.length;
  const cut = trimmed.slice(0, budget);
  const lastSpace = cut.lastIndexOf(' ');
  const safeCut = lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
  return `${safeCut.trim()}${ellipsis}`;
}

// Every [STAT: ...] marker (left in place by contentWriter.js, step 4) is a
// literal "[STAT: ...]" bracket in the writer's text — confirmed on a real
// live WordPress page, it renders as raw, visibly-broken placeholder text.
// renderPage.js already strips this before rendering; this renderer (the one
// wordpressAdapter.js and the GitHub-fallback path actually use) never did —
// a real, confirmed gap, fixed here. Same regex/behavior as renderPage.js's
// own stripStatMarkers(), duplicated rather than shared per this codebase's
// small-per-file-helper convention (CLAUDE.md §10).
function stripStatMarkers(html) {
  if (!html) return html;
  return html
    .replace(/\s*\[STAT:[^\]]*\]\s*/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([.,;:!?)])/g, '$1')
    .replace(/\(\s*\)/g, '')
    .trim();
}

// Title-cases a raw keyword/topic string into an H1-ready heading — e.g.
// "how to identify growth gaps in a manufacturing business" ->
// "How to Identify Growth Gaps in a Manufacturing Business". Standard
// AP-style title case: the first and last word are always capitalized;
// short "minor" words (articles, coordinating conjunctions, short
// prepositions) stay lowercase everywhere else. Deterministic and pure — no
// AI call, no risk of drifting from the actual primary keyword the URL slug
// is also derived from (slugifyForFile() below already uses entry.keyword
// directly; this is the same source of truth, just formatted for display).
const TITLE_CASE_MINOR_WORDS = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'nor', 'of', 'on', 'or', 'so', 'the', 'to', 'up', 'yet']);

// A token that's already fully uppercase in the ORIGINAL text (e.g. "AI",
// "API", "CRM", "B2B", "SEO") is preserved exactly as written, instead of
// being lowercased then re-capitalized down to just its first letter (the
// old behavior turned "AI" into "Ai" — confirmed on a real generated page:
// keyword "AI company search" rendered as H1 "Ai Company Search"). Generic
// on purpose, no hardcoded acronym list: any word that is its own uppercase
// form AND differs from its own lowercase form (i.e. contains at least one
// letter) is treated as a deliberate acronym. A word with no letters at all
// (e.g. "2024") has toUpperCase()===toLowerCase()===itself and is correctly
// excluded, falling through to the normal path below unaffected.
function isAllCapsAcronym(word) {
  return word === word.toUpperCase() && word !== word.toLowerCase();
}

export function toTitleCase(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  return words
    .map((word, i) => {
      if (isAllCapsAcronym(word)) return word;
      const lower = word.toLowerCase();
      if (i !== 0 && i !== words.length - 1 && TITLE_CASE_MINOR_WORDS.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

// A URL-safe slug for the committed filename — independent of
// renderPageTsx()'s own componentName/routePath scheme, since this render
// path never touches an existing app's routing conventions at all.
// Letters and digits of non-Latin scripts (Hindi, Tamil, Arabic, Cyrillic, ...)
// are kept, so such a keyword gets a readable slug instead of "page"; any Latin
// text (plain or accented) gives exactly the slug it always did, so no existing
// page's URL changes.
const SLUG_KEEP_NON_LATIN = /[\p{L}\p{M}\p{N}]/u;
const LATIN_SCRIPT = /\p{Script=Latin}/u;
export function slugifyForFile(input) {
  const base = [...String(input || '').toLowerCase().trim()]
    .map((c) => (/[a-z0-9]/.test(c) || (SLUG_KEEP_NON_LATIN.test(c) && !LATIN_SCRIPT.test(c) && c.charCodeAt(0) > 127) ? c : '-'))
    .join('')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'page';
}

// The page's visible H1 (and WordPress post title): a keyword the user typed
// (entry.exact_keyword) exactly as typed, only an all-lowercase one getting a
// capital first letter; otherwise the title-cased keyword, as before.
export function pageH1(entry, fallback = '') {
  const exact = exactKeywordOf(entry);
  if (exact) return displayExactKeyword(exact);
  return toTitleCase(entry?.keyword) || fallback;
}

export function renderFaqHtml(faq) {
  if (!Array.isArray(faq) || !faq.length) return '';
  const items = faq
    .map(
      (f) => `
      <details class="faq-item">
        <summary><strong>${escapeHtml(f.question)}</strong></summary>
        <div class="faq-answer">${applyBodyFontSize(stripStatMarkers(f.answerHtml || ''))}</div>
      </details>`
    )
    .join('\n');
  return `
    <section class="pseo-faq">
      <h2>Frequently Asked Questions</h2>
      ${items}
    </section>`;
}

// The single authoritative FAQ source is content.faq (rendered by
// renderFaqHtml() above) — never content.sections. Confirmed root cause of a
// real production bug (a live WordPress page with TWO "Frequently Asked
// Questions" headings): contentWriter.js's own blueprint occasionally
// included an FAQ-shaped outline entry (e.g. "Frequently Asked Questions
// About X"), which got written as a normal body section and rendered here
// alongside the real content.faq array. contentWriter.js's
// filterOutlineSections() now drops this at generation time so it should
// never reach this renderer for new content — this filter is the second,
// defense-in-depth layer (this renderer previously had NO such filter at
// all, unlike renderPage.js's own equivalent, which is the reason this
// exact bug reached WordPress specifically) so an older/malformed blueprint
// still renders correctly.
const FAQ_HEADING_RE = /frequently asked questions|^faqs?$/i;

// Also drops AI-written "References"/"Sources" sections — the fixed
// References section below (renderReferencesHtml()) is the only one rendered.
function filterFaqLikeSections(sections) {
  const all = Array.isArray(sections) ? sections : [];
  return all.filter((s) => !FAQ_HEADING_RE.test((s?.heading || '').trim()) && !isReferencesHeading(s?.heading));
}

// "References & industry sources" — rendered only from content.references,
// re-validated here (citable + https + unique, max 4). Empty → nothing.
export function renderReferencesHtml(references) {
  const refs = sanitizeReferences(references);
  if (!refs.length) return '';
  const items = refs
    .map(
      (r) =>
        `      <li style="margin:0 0 0.5rem;line-height:1.5;"><a href="${escapeHtml(r.url)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(r.title)}</a> <span class="pseo-ref-type" style="opacity:0.7;font-size:0.85em;">(${escapeHtml(referenceLabel(r.type))})</span></li>`
    )
    .join('\n');
  return `    <section class="pseo-references">
      <h2>${escapeHtml(REFERENCES_HEADING)}</h2>
      <ul class="pseo-ref-list" style="list-style:none;padding:0;margin:0;">
${items}
      </ul>
    </section>`;
}

function renderFaqJsonLd(faq) {
  if (!Array.isArray(faq) || !faq.length) return '';
  const stripTags = (html) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faq.map((f) => ({
      '@type': 'Question',
      name: f.question,
      acceptedAnswer: { '@type': 'Answer', text: stripTags(stripStatRefs(f.answerHtml)) },
    })),
  };
  // Escape "<" the same way renderPage.js's safeJsonLd() does, so a literal
  // "</script>" inside the JSON can never close the tag early.
  return `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>`;
}

// Inline styles, alongside the class names below — not either/or. The
// class names alone are enough on renderStaticHtmlPage()'s own two
// templates (each carries a real <style> block, CLAUDE.md's site-aware
// rendering pass), but buildCtaHtml()/buildResourceCtaHtml() are ALSO the
// path that reaches a WordPress post's `post.content`
// (wordpressAdapter.js), which this file's own renderContentBodyHtml()
// comment already established never carries this module's <style> block —
// so the class name alone renders as a bare, unstyled link there today.
// Inline styles are the same fix applyBodyFontSize() already uses for
// exactly this constraint (a destination theme this code doesn't control).
// A real, visible ":hover" transition can't be expressed via a plain style
// attribute — WordPress-rendered buttons get the same solid base look
// (padding/radius/color/cursor) without the hover animation the other two
// paths' real stylesheets provide; not worth embedding a <style> tag into
// post content just for a hover microinteraction.
// FIX (root cause of "generated pages are always blue," WordPress path):
// same hardcoded indigo literal as the two static-HTML templates above, but
// with no override mechanism at all here (renderContentBodyHtml() never
// receives a siteProfile — see its own comment) — every WordPress-published
// page's CTA button was unconditionally this exact color regardless of the
// destination site's real theme/branding. Changed to the same neutral
// (zinc-800) used everywhere else in this file for consistency.
const CTA_BUTTON_INLINE_STYLE =
  'display:inline-block;margin-top:1rem;padding:0.9rem 2.25rem;border-radius:9999px;font-weight:700;font-size:0.9375rem;text-decoration:none;background-color:#27272a;color:#fff;cursor:pointer;';
const RESOURCE_CTA_BUTTON_INLINE_STYLE =
  'display:inline-block;padding:0.3rem 0.85rem;margin:0 0.15rem;border-radius:9999px;border:1.5px solid #27272a;font-weight:600;font-size:0.9em;line-height:1.5;text-decoration:none;color:#27272a;cursor:pointer;';

export function buildCtaHtml(cta) {
  if (!cta) return '';
  return `
    <section class="pseo-cta">
      ${cta.headline ? `<h2>${escapeHtml(cta.headline)}</h2>` : ''}
      ${applyBodyFontSize(stripStatMarkers(cta.bodyHtml || ''))}
      ${cta.primaryActionPath ? `<a class="pseo-cta-button" style="${CTA_BUTTON_INLINE_STYLE}" href="${escapeHtml(cta.primaryActionPath)}">${escapeHtml(cta.actionLabel || 'Learn more')}</a>` : ''}
    </section>`;
}

// Resource-Based CTA feature, Phase 2. content.resourceCta was ALREADY
// hard-validated against the project's real resource_map in
// contentWriter.js (validateResourceCta()) before ever being saved — its
// url/title are trusted by the time they reach here, same as every other
// already-validated field this renderer displays. Returns '' (renders
// nothing) when null — a page with no genuinely relevant resource is a
// normal outcome, not a missing/broken CTA. Required exact copy, never
// AI-generated — a fixed sentence template so the wording can never drift,
// same "structural UI copy is hardcoded in the renderer" convention
// buildCtaHtml() above already uses for its own "Learn more" button label.
// Shared by every rendering path in this file (renderContentBodyHtml() for
// WordPress, and renderStaticHtmlPage()'s single ctaHtml/resourceCtaHtml
// pair reused across both its chrome-wrapped and fallback-generic
// templates) — one implementation, never a second hand-copied version.
export function buildResourceCtaHtml(resourceCta) {
  if (!resourceCta || !resourceCta.url || !resourceCta.title) return '';
  return `
    <section class="pseo-resource-cta">
      <p>Want a deeper framework? Explore our <a href="${escapeHtml(resourceCta.url)}" class="pseo-resource-cta-button" style="${RESOURCE_CTA_BUTTON_INLINE_STYLE}">${escapeHtml(resourceCta.title)}</a>.</p>
    </section>`;
}

// content.conclusion (contentWriter.js's shared content-generation layer,
// CLAUDE.md §14) — one final section, rendered after FAQ and immediately
// before the CTA (see both call sites below). Reuses the exact same
// "pseo-section" class/heading pattern every regular body section already
// uses, so it inherits this file's existing heading font-weight/table/
// paragraph-spacing CSS automatically — no new styling needed.
function buildConclusionHtml(conclusion) {
  if (!conclusion?.bodyHtml) return '';
  return `
    <section class="pseo-section">
      <h2>${escapeHtml(conclusion.headline || 'Conclusion')}</h2>
      ${applyBodyFontSize(stripStatMarkers(conclusion.bodyHtml))}
    </section>`;
}

// Body/content font size — WordPress live-testing found generated article
// text reads too small. renderContentBodyHtml() (below) is what actually
// becomes a WordPress post's `content` field, and it previously emitted
// PLAIN semantic HTML with no styling at all: the `pseo-*` class names on
// each element have no matching CSS anywhere (WordPress never sees this
// module's own <style> block, only renderStaticHtmlPage()'s standalone pages
// do), so body text rendered at whatever size the destination site's OWN
// theme happens to default paragraphs to — genuinely unstyled, not merely
// "small". Since we can't and shouldn't touch a destination site's theme
// CSS globally, this wraps the generated body in one inline-styled
// container instead — scoped to exactly this generated content, nothing
// else on the page. Font-size only; headings are deliberately NOT resized
// here (kept at whatever size the destination theme already renders them),
// matching the explicit "increase body copy, leave heading hierarchy alone"
// requirement. `!important` is used ONLY on the two rules that would
// otherwise silently lose to many themes' own more-specific
// `.entry-content p` (or similar) selectors — inline styles alone are not
// always specific enough to win that fight, and a scoped font-size bump
// that a theme's own CSS quietly overrides would ship as no fix at all.
const PSEO_BODY_FONT_SIZE = '1.125rem'; // ~18px — a real, noticeable step up from the ~16px browser/theme default
const PSEO_BODY_LINE_HEIGHT = '1.75';
// Vertical gap after a paragraph/list block — reduced from the original
// 1.25rem (confirmed too loose/sparse-reading against the page's own
// deliberately large font-size/line-height above) to a more compact,
// still-clearly-readable gap. One shared constant (not a hardcoded literal
// repeated per template) so every template/inline-style consumer below
// stays in sync and this is a one-line change to retune later.
const PSEO_PARAGRAPH_SPACING = '0.85rem';
const PSEO_CONTENT_INLINE_STYLE = `font-size:${PSEO_BODY_FONT_SIZE};line-height:${PSEO_BODY_LINE_HEIGHT};`;

// ---- Link colour ----
// Links must read as links on any theme: the site's accent colour when it is
// readable on the content background (WCAG AA, 4.5:1), else a standard blue.
// Always underlined (see the callers), so colour is never the only cue.
const LINK_ON_LIGHT = '#1d4ed8';
const LINK_ON_DARK = '#93c5fd';
const WHITE = [255, 255, 255];
const BLACK = [0, 0, 0];

// #rgb / #rrggbb / rgb() / rgba() -> [r, g, b]; null for anything else
// (oklch, var(), names) or a fully transparent colour.
function parseRgb(color) {
  const raw = String(color || '').trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(raw);
  if (hex) {
    const n = parseInt(hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*([\d.]+)%?\s*)?\)$/.exec(raw);
  if (!rgb || (rgb[4] !== undefined && Number(rgb[4]) === 0)) return null;
  return [rgb[1], rgb[2], rgb[3]].map(Number);
}

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

export function readableLinkColor({ accent = null, background = null } = {}) {
  const bg = parseRgb(background) || WHITE;
  const fg = parseRgb(accent);
  if (fg && contrastRatio(fg, bg) >= 4.5) return accent;
  return contrastRatio(bg, WHITE) > contrastRatio(bg, BLACK) ? LINK_ON_DARK : LINK_ON_LIGHT;
}

// WordPress body: every plain link in the prose blocks gets an inline style,
// which a theme can't strip or out-rank (motm.tech's `a { color: inherit;
// text-decoration: none }`). Anchors that already carry a style (buttons) are
// left alone; CTA and TOC blocks are never passed in.
export function styleProseLinks(html, color) {
  const style = `color:${String(color).replace(/["<>]/g, '')};text-decoration:underline;text-underline-offset:2px;`;
  return String(html || '').replace(/<a\b(?![^>]*\sstyle=)/gi, `<a style="${style}"`);
}
// margin-bottom added here (issue: paragraph spacing) alongside the
// pre-existing font-size/line-height !important rules, same reasoning as
// both of those: a destination WordPress theme can zero paragraph margin
// entirely (the exact reset already confirmed on quickicp.com's own
// stylesheet, a different destination but the same class of theme reset),
// and a non-!important inline style alone isn't always specific enough to
// beat a theme's own `.entry-content p` rule.
const PSEO_PARAGRAPH_INLINE_STYLE = `font-size:${PSEO_BODY_FONT_SIZE} !important;line-height:${PSEO_BODY_LINE_HEIGHT} !important;margin:0 0 ${PSEO_PARAGRAPH_SPACING} !important;`;
// A list item wants a visibly smaller gap than a full paragraph break — the
// same PSEO_PARAGRAPH_SPACING value here would still read as too loose
// between consecutive <li>s in one list, so this uses the same smaller value
// the other two templates in this file already use for list-item spacing.
const PSEO_LIST_ITEM_INLINE_STYLE = `font-size:${PSEO_BODY_FONT_SIZE} !important;line-height:${PSEO_BODY_LINE_HEIGHT} !important;margin:0 0 0.5rem !important;`;

// Standalone .html pages only (renderStaticHtmlPage) — never the WordPress
// body (renderContentBodyHtml), which keeps PSEO_PARAGRAPH_SPACING above.
const STATIC_PARAGRAPH_SPACING = '1.25rem';

// Article spacing and design layer for renderStaticHtmlPage(), appended last
// in its <style> so it wins over earlier template rules. When the page is
// wrapped in the host site's chrome, the host stylesheet is loaded too; its
// element-level rules (e.g. a site-wide `section { padding-block }`, alternating
// section backgrounds, `a { color: inherit; text-decoration: none }`, large
// h2 sizes) would otherwise reach the article. Everything here is scoped to
// the article container so it outranks those element selectors and never
// touches the host's own header/footer. Colours come from the site's captured
// tokens; fallbacks are neutral.
function buildStaticArticleCss(scope, { accent, link = accent, text, headingFont }) {
  const linkSel = `${scope} a:not(.pseo-cta-button):not(.pseo-resource-cta-button)`;
  const textColor = text || 'inherit';
  return `
  ${scope} section:not(.pseo-cta) { padding: 0; background: transparent; }
  ${scope} .pseo-section { margin: 0; }
  ${scope} p { margin: 0 0 ${STATIC_PARAGRAPH_SPACING}; max-width: none; color: ${textColor}; }
  ${scope} ul, ${scope} ol { margin: 0 0 ${STATIC_PARAGRAPH_SPACING}; padding-left: 1.5rem; }
  ${scope} ul { list-style: disc; }
  ${scope} ol { list-style: decimal; }
  ${scope} li { margin-bottom: 0.5rem; color: ${textColor}; }
  ${scope} li::marker { color: ${accent}; }
  ${scope} h2 { font-size: clamp(1.4rem, 3vw, 1.75rem); font-weight: 700; line-height: 1.25; margin: 3rem 0 1.25rem; padding-bottom: 0.6rem; border-bottom: 1px solid ${THEME_LINE};${headingFont ? ` font-family: ${headingFont};` : ''} color: ${textColor}; }
  ${scope} h3 { font-size: clamp(1.1rem, 2vw, 1.3rem); font-weight: 600; line-height: 1.35; margin: 2.25rem 0 0.75rem;${headingFont ? ` font-family: ${headingFont};` : ''} color: ${textColor}; }
  ${scope} h4 { font-size: 1.05rem; font-weight: 600; line-height: 1.4; margin: 1.75rem 0 0.5rem; color: ${textColor}; }
  ${scope} .pseo-faq h2, ${scope} .pseo-references h2, ${scope} .pseo-data-sources h2 { margin-top: 3rem; }
  ${scope} .pseo-cta h2 { margin-top: 0; padding-bottom: 0; border-bottom: none; }
  ${linkSel} { color: ${link}; text-decoration: underline; text-underline-offset: 2px; }
  ${linkSel}:hover { opacity: 0.85; }
  ${scope} th, ${scope} td { border: 1px solid ${THEME_LINE}; padding: 0.65rem 0.9rem; text-align: left; vertical-align: top; }
  ${scope} thead th { background: ${THEME_WASH}; color: inherit; }
  ${scope} table p { margin: 0; }
  @media (max-width: 640px) { ${scope} table { display: block; overflow-x: auto; } }
  ${scope} .pseo-references ul { list-style: none; padding-left: 0; margin: 0; }
  ${scope} .pseo-references a { font-weight: 500; }
`;
}

// Applies the scoped body-copy sizing directly to every <p>/<li> in a chunk
// of already-generated HTML (contentWriter.js's own output — lead/section
// bodies/FAQ answers), rather than relying only on the wrapping container's
// inline style to cascade — a theme with its own `.entry-content p{font-size:...}`
// rule can otherwise still win over an ancestor's plain (non-!important)
// inline style. Deliberately untouched: headings (h2/h3/h4), <a>, <strong>,
// <em> — sizing/hierarchy for those stays exactly as the destination theme
// already renders them.
function applyBodyFontSize(html) {
  if (!html) return html;
  return html
    .replace(/<p(\s[^>]*)?>/gi, (match, attrs) => `<p${attrs || ''} style="${PSEO_PARAGRAPH_INLINE_STYLE}">`)
    .replace(/<li(\s[^>]*)?>/gi, (match, attrs) => `<li${attrs || ''} style="${PSEO_LIST_ITEM_INLINE_STYLE}">`);
}

// Body-only HTML — no <html>/<head>/<style> wrapper, and deliberately NO
// repeated <h1> for the title (unlike renderStaticHtmlPage() below) — for a
// destination that already renders its own page chrome and title from
// separate fields, e.g. a WordPress post: post.title carries the title,
// post.content carries only this (server/pseo/publishers/wordpressAdapter.js,
// the "Final Stage: Deployment Integration" work). Reuses renderFaqHtml()
// above and the same CTA assembly renderStaticHtmlPage() itself uses, so
// there's still only one place that knows how to turn contentWriter.js's
// output shape into FAQ/CTA HTML — never a third, hand-copied version.
//
// Deliberately does NOT accept a `siteProfile` parameter (site-aware PSEO
// rendering pass) — WordPress's own active theme already supplies the
// site's header/nav/footer/branding for every post regardless of what
// content this function produces, so injecting siteProfile.externalChrome's
// captured header/footer HTML here would duplicate WordPress's own chrome,
// not preserve it. This holds regardless of whether externalChrome.designTokens
// is populated (websiteSnapshot.js's extractDesignTokens(), a later,
// conservative inline-style-only extraction — see that file's own comment) —
// a content-area color-coordination mode built on it would still fight
// WordPress's own theme the same way header/footer injection would, so this
// function stays siteProfile-free by design, not by that field's own
// availability.
// `h1Title` (optional): only for a WordPress site whose theme does NOT print
// the post title as a visible H1 (wordpressAdapter.js themeShowsPostTitle).
// Then the body carries the page's one H1 itself — the same text as the
// post title. Omitted (every other caller/site) → output unchanged.
// `linkColor`: readableLinkColor() of the site (wordpressAdapter.js); a
// readable blue by default.
// WordPress body only: FAQPage schema for AEO and glossary pages
// (contentTypes.js). Other pages' WordPress body is unchanged; the full
// static page always has it (renderStaticHtmlPage()).
const FAQ_SCHEMA_TYPES = new Set(['aeo', 'glossary']);
export function wordpressFaqSchema(content) {
  return FAQ_SCHEMA_TYPES.has(content?.contentType) ? renderFaqJsonLd(content.faq) : '';
}

export function renderContentBodyHtml(content = {}, { h1Title = null, linkColor = readableLinkColor() } = {}) {
  // [Sn] -> source links; charts as HTML/CSS bars (WordPress may strip <svg>).
  // No-op without content.stats.
  content = applyStatCitations(content, { chartMode: 'html' });
  const h1Html = h1Title ? `<h1 class="pseo-title">${escapeHtml(h1Title)}</h1>` : '';
  // Never rendered — removed per explicit client direction: no free-standing
  // paragraph between the H1 (the WordPress post title) and the first H2
  // section, regardless of content. contentWriter.js no longer generates
  // content.answerFirst either (always null going forward), but this stays
  // unconditional so an OLDER already-saved entry that still has a real
  // value here also stops showing it the next time this page is
  // re-rendered/republished.
  const leadHtml = '';
  const sectionsHtml = filterFaqLikeSections(placeImagesInSections(content.sections, content.images))
    .map((s) => {
      const level = ['h2', 'h3', 'h4'].includes(s.level) ? s.level : 'h2';
      return `<section class="pseo-section">\n<${level}>${escapeHtml(s.heading)}</${level}>\n${applyBodyFontSize(stripStatMarkers(s.bodyHtml || ''))}\n</section>`;
    })
    .join('\n');
  const prose = styleProseLinks(
    [sectionsHtml, renderFaqHtml(content.faq), wordpressFaqSchema(content), buildConclusionHtml(content.conclusion), renderReferencesHtml(content.references), renderDataSourcesHtml(content.stats), renderRelatedPagesHtml(content.relatedPages)]
      .filter(Boolean)
      .join('\n'),
    linkColor
  );
  const body = [
    leadHtml,
    prose,
    buildResourceCtaHtml(content.resourceCta),
    buildCtaHtml(content.cta),
  ]
    .filter(Boolean)
    .join('\n');
  // The wrapping div's own inline font-size/line-height is a second,
  // belt-and-suspenders layer (covers anything applyBodyFontSize() didn't
  // touch, e.g. FAQ answer <p>s not routed through it) — never the sole
  // mechanism, since it alone can lose to a more specific theme selector.
  // WordPress has no TOC by default, so only a sidebar or an interactive CTA
  // changes this output; everything else keeps the existing body as-is.
  const presentation = content.presentation || null;
  if (isDefaultPresentation(presentation) || (!hasSidebar(presentation) && presentation.ctaMode !== 'interactive')) {
    return `<div style="${PSEO_CONTENT_INLINE_STYLE}">\n${h1Html ? `${h1Html}\n` : ''}${body}\n</div>`;
  }
  return renderWordpressPresentation(content, presentation, h1Html, linkColor);
}

// WordPress body with a TOC/CTA layout. WordPress only owns the post body
// (the theme owns everything around it), so the layout is self-contained:
// one root element, a scoped style block with !important and a reset for
// theme wrappers that would break position:sticky — applied only on pages
// containing this root (pageLayout.js buildLayoutCss hardened mode). The
// floating CTA is never requested here: contentPreferences.js blocks it for
// WordPress and resolvePresentation() downgrades it.
const WP_ROOT_ID = 'pseo-wp-root';
function renderWordpressPresentation(content, presentation, h1Html = '', linkColor = readableLinkColor()) {
  const interactive = presentation.ctaMode === 'interactive';
  const sidebar = hasSidebar(presentation);
  const nextId = makeHeadingIdFactory();
  const tocEntries = [];
  const sectionsHtml = filterFaqLikeSections(placeImagesInSections(content.sections, content.images))
    .map((s) => {
      const level = ['h2', 'h3', 'h4'].includes(s.level) ? s.level : 'h2';
      const id = nextId(s.heading);
      if (level === 'h2') tocEntries.push({ id, text: s.heading });
      return `<section class="pseo-section">\n<${level} id="${escapeHtml(id)}">${escapeHtml(s.heading)}</${level}>\n${applyBodyFontSize(stripStatMarkers(s.bodyHtml || ''))}\n</section>`;
    })
    .join('\n');
  let endCta = buildCtaHtml(content.cta);
  if (interactive) endCta = buildCtaCardHtml(content.cta, { interactive, className: 'pseo-cta-interactive' });
  const prose = styleProseLinks(
    [sectionsHtml, renderFaqHtml(content.faq), wordpressFaqSchema(content), buildConclusionHtml(content.conclusion), renderReferencesHtml(content.references), renderDataSourcesHtml(content.stats), renderRelatedPagesHtml(content.relatedPages)]
      .filter(Boolean)
      .join('\n'),
    linkColor
  );
  const articleBody = [
    prose,
    buildResourceCtaHtml(content.resourceCta),
    endCta,
  ]
    .filter(Boolean)
    .join('\n');
  const inner = sidebar
    ? wrapWithSidebar(presentation.toc, buildSidebarHtml(presentation, buildTocNavHtml(tocEntries), content.cta), articleBody)
    : articleBody;
  const css = buildLayoutCss(`#${WP_ROOT_ID}`, { hardened: true });
  // The H1 sits above the sidebar layout (full width), never inside a column.
  return `<div id="${WP_ROOT_ID}" style="${PSEO_CONTENT_INLINE_STYLE}">\n<style>${css}</style>\n${h1Html ? `${h1Html}\n` : ''}${inner}\n</div>`;
}

// siteProfile.externalChrome is only usable when there's at least a header,
// footer, or nav to wrap content with — a stylesheet/logo alone isn't
// reason enough to abandon the safe, fully self-contained fallback
// template. navHtml counts too (generic, not site-specific): a real site
// whose top navigation is a bare <nav> with no <header> wrapper and no
// <footer> at all would otherwise never qualify for chrome-wrapped
// rendering despite a perfectly real, usable navigation having been
// captured.
function usableExternalChrome(siteProfile) {
  const chrome = siteProfile?.externalChrome;
  if (!chrome) return null;
  return chrome.headerHtml || chrome.footerHtml || chrome.navHtml ? chrome : null;
}

// The stored site shell (siteShell.js) when the project has one, shaped like
// externalChrome for the template below; otherwise the per-page scrape.
function pageChrome(siteProfile) {
  const shell = siteProfile?.siteShell;
  if (shell && (shell.headerHtml || shell.footerHtml)) {
    const scraped = siteProfile.externalChrome || {};
    return {
      shell,
      headerHtml: shell.headerHtml,
      footerHtml: shell.footerHtml,
      assetBaseUrl: shell.origin,
      accentColor: shell.accentColor || scraped.accentColor || null,
      designTokens: shell.designTokens || scraped.designTokens || null,
    };
  }
  return usableExternalChrome(siteProfile);
}

function buildChromeStylesheetLinks(chrome) {
  const urls = [...(chrome.stylesheetUrls || []), ...(chrome.fontUrls || [])];
  return urls.map((url) => `<link rel="stylesheet" href="${escapeHtml(url)}" />`).join('\n');
}

// usableExternalChrome() below accepts a footer-only capture as "usable" —
// confirmed on real live pages (motsb2b.com, quickicp.com) that header
// capture can fail while footer capture succeeds, which previously shipped
// a page with real site styling/footer but literally no way back to the
// site at all. This is the fallback for exactly that case: small, entirely
// self-generated (no captured third-party HTML, so no sanitizeCapturedHtml()
// call is needed here — every value either comes from escapeHtml() or is a
// literal) — just a home link, plus the site's own logo image if one was
// captured. Never used when a real headerHtml was found; that's still
// preferred and rendered as-is.
//
// FIX (real bug, confirmed on a real live page): when no logoUrl was
// captured EITHER (true for every motsb2b.com/quickicp.com page seen so
// far — the same capture gap that leaves headerHtml null also tends to
// leave logoUrl null), this used to return an <a> with literally nothing
// inside it — a fully empty, invisible link with only a 1px border-bottom
// for the whole "header." It rendered correctly in the HTML source, so it
// was easy to miss, but was indistinguishable from "no header at all" to
// an actual visitor. Now falls back to visible text — companyName if
// available, else a plain "Home" label — so there is always something a
// visitor can actually see and click.
function buildFallbackHeaderHtml(chrome, companyName) {
  const homeHref = chrome.assetBaseUrl ? `${chrome.assetBaseUrl}/` : '/';
  const logoImg = chrome.logoUrl ? `<img src="${escapeHtml(chrome.logoUrl)}" alt="" style="height:2rem;width:auto;" />` : '';
  const label = logoImg ? '' : `<span style="font-weight:700;font-size:1.05rem;">${escapeHtml(companyName || 'Home')}</span>`;
  return `<header class="pseo-fallback-header" style="padding:1rem 1.5rem;border-bottom:1px solid #e2e8f0;"><a href="${escapeHtml(homeHref)}" style="display:inline-flex;align-items:center;gap:0.5rem;text-decoration:none;color:inherit;">${logoImg}${label}</a></header>`;
}

// Matches any CSS Color Level 4 function-style color this codebase's own
// extraction already validates as real (isValidCssColorValue()/
// isRawHslTriplet(), websiteSnapshot.js/themeResolution.js: rgb/rgba, hsl/
// hsla, hwb, lab, lch, oklab, oklch, color(...)) — captures the function
// name and its full argument list so a light tint can be produced
// generically, without needing to understand or convert between color
// spaces. Deliberately excludes plain rgb()/hex, which the two branches
// above already handle with their own established, unchanged output shape.
const CSS_COLOR_FUNCTION_TINT_RE = /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(\s*([\s\S]+?)\s*\)$/i;

// Converts an accent-color string into a light tint at the given alpha —
// accentColor (used just below, in renderStaticHtmlPage()'s chrome-wrapped
// branch) can be a plain hex literal, a legacy "rgb(r, g, b)" string from
// websiteSnapshot.js's detectAccentColor(), or — since the role-aware
// design-token extraction pass — a real CSS Color Level 4 function value
// (oklch()/hsl()/etc.) pulled straight from a site's own :root custom
// property. Root cause of a real bug: this function only ever recognized
// hex/plain-rgb and returned anything else UNCHANGED (no tint applied at
// all) — confirmed directly on two real sites (revxforge.com, quickhowl.com)
// whose accentColor is an oklch() value: the CTA card ended up the exact
// same FULL-STRENGTH color as the button sitting on top of it, instead of a
// light tint, so the two were visually indistinguishable from each other.
//
// Fix, kept generic (no per-site branching, no hardcoded color): every
// modern CSS color function accepts an alpha component — either appended
// with CSS Color 4's unified "/ alpha" syntax (the space-separated modern
// argument form, e.g. "oklch(50% .19 258 / 0.08)"), or, for the
// comma-separated legacy argument form still seen in the wild
// (hsl(h, s%, l%) etc.), as a plain 4th comma-separated value — both are
// valid, real CSS browsers already render correctly; this never converts
// between color spaces, it only edits the alpha component of whatever
// function the site already declared. A color that already carries its own
// alpha (either form) has that EXISTING alpha component replaced, never
// left in place and never duplicated — the whole point of this function is
// to produce a specific, predictable light-tint alpha for a card
// background, so an input alpha of e.g. 0.9 must not silently survive and
// defeat that.
function toRgbaTint(color, alpha) {
  const raw = (color || '').trim();

  const hex = /^#([0-9a-fA-F]{6})$/.exec(raw);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }
  const rgb = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(raw);
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }

  const fn = CSS_COLOR_FUNCTION_TINT_RE.exec(raw);
  if (fn) {
    const name = fn[1];
    const args = fn[2].trim();
    if (args.includes(',')) {
      // Legacy comma-separated argument form — an existing 4th
      // (comma-separated) segment is the color's own alpha; drop it before
      // appending ours, so the result always has exactly one alpha value.
      const parts = args.split(',').map((p) => p.trim());
      const base = parts.length >= 4 ? parts.slice(0, -1) : parts;
      return `${name}(${base.join(', ')}, ${alpha})`;
    }
    // Modern space-separated argument form — strip an existing "/ alpha"
    // suffix (a bare number or a percentage) before appending ours.
    const withoutAlpha = args.replace(/\s*\/\s*[\d.]+%?\s*$/, '').trim();
    return `${name}(${withoutAlpha} / ${alpha})`;
  }

  return raw;
}

// Renders one entry's already-written content (contentWriter.js's output
// shape — see CLAUDE.md §14: meta/answerFirst/sections/faq/cta) into a
// complete HTML page. Never throws — a missing/malformed piece degrades to
// an empty section rather than failing the whole render, same "content is
// what it is, render what's there" convention as renderPageTsx().
//
// `siteProfile` is optional (site-aware PSEO rendering pass) — see this
// file's own header comment for the two modes this produces.
//
// `canonicalUrl` (optional) — the page's own real, final public URL, when
// the caller already knows it at render time (e.g. githubTargetPublisher.js/
// vpsAdapter.js both compute this via the exact same URL-construction logic
// their own live-check already uses, BEFORE calling this function, since the
// eventual file path/public URL is decided by the caller, not this
// renderer). Deliberately NOT derived inside this function — this renderer
// has no access to the target site's real domain or the caller's own
// file-path decision, and guessing either would risk emitting a canonical
// tag pointing at a URL the page doesn't actually live at, which is worse
// than omitting the tag entirely. When omitted (null/undefined), no
// canonical tag is emitted at all — same "never invent" discipline as
// accentColor/designTokens elsewhere in this file.
// `shellCssHref(name)` (optional): published URL of a stored-shell CSS file
// (siteShell.js shellCssFiles()); without it the shell's CSS is inlined.
// `analytics: false` leaves the site's analytics tag out (previews).
export function renderStaticHtmlPage({ content = {}, entry = {}, companyName, siteProfile = null, canonicalUrl = null, shellCssHref = null, analytics = true }) {
  content = applyStatCitations(content); // [Sn] -> source links; no-op without content.stats
  // `title` (the <title> tag / meta title / JSON-LD headline) can stay
  // AI-written/SEO-optimized — that's a legitimate separate concern. The H1
  // is a DIFFERENT value: it must reliably be the primary keyword/topic
  // (entry.keyword), never an AI-generated field that could drift from it —
  // the same source of truth slugifyForFile() below already uses for the
  // URL. See toTitleCase()'s own comment above.
  const title = content?.meta?.title || entry?.keyword || 'Untitled Page';
  const h1Title = pageH1(entry, title);
  // Meta description length safety net — pagePlanner.js now instructs a
  // max-160-char description (and seoValidation.js scores it), but this is
  // the one place that actually SHIPS into the <meta> tag, so it gets its
  // own hard, unconditional truncation too — never trust an upstream
  // instruction alone to guarantee an output constraint (same "instruct AND
  // verify" principle as stripEmDashes() being the real safety net for
  // NO_EM_DASH_INSTRUCTION, contentWriter.js). Truncates at the last whole
  // word boundary within 160 chars, never mid-word, appending "..." only
  // when actually truncated.
  const rawDescription = content?.meta?.description || '';
  const description = truncateMetaDescription(rawDescription, 160);
  const fileSlug = slugifyForFile(entry?.keyword || title);
  const canonicalTag = canonicalUrl ? `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />` : '';

  let sectionsHtml = filterFaqLikeSections(placeImagesInSections(content.sections, content.images))
    .map((s) => {
      const level = ['h2', 'h3', 'h4'].includes(s.level) ? s.level : 'h2';
      return `<section class="pseo-section">\n<${level}>${escapeHtml(s.heading)}</${level}>\n${stripStatMarkers(s.bodyHtml || '')}\n</section>`;
    })
    .join('\n');

  let ctaHtml = content.cta
    ? `
    <section class="pseo-cta">
      ${content.cta.headline ? `<h2>${escapeHtml(content.cta.headline)}</h2>` : ''}
      ${stripStatMarkers(content.cta.bodyHtml || '')}
      ${content.cta.primaryActionPath ? `<a class="pseo-cta-button" href="${escapeHtml(content.cta.primaryActionPath)}">${escapeHtml(content.cta.actionLabel || 'Learn more')}</a>` : ''}
    </section>`
    : '';

  // content.conclusion (contentWriter.js's shared content-generation layer)
  // — one final section, after FAQ, immediately before the CTA above.
  // Reuses buildConclusionHtml() rather than a third hand-copied version of
  // the same markup (renderContentBodyHtml() above already uses it too).
  let conclusionHtml = buildConclusionHtml(content.conclusion);

  // Resource-Based CTA feature, Phase 2 — placed between the conclusion and
  // the existing company/contact CTA in BOTH templates below (the
  // chrome-wrapped branch and the fallback-generic branch both reuse this
  // one value, same as ctaHtml/conclusionHtml above).
  let resourceCtaHtml = buildResourceCtaHtml(content.resourceCta);
  let referencesHtml = [renderReferencesHtml(content.references), renderDataSourcesHtml(content.stats), renderRelatedPagesHtml(content.relatedPages)].filter(Boolean).join('\n');
  let faqHtml = renderFaqHtml(content.faq);

  // Content preferences (TOC / CTA placement) — content.presentation is
  // resolved per publish by publishEntry.js (pageLayout.js). Default keeps
  // every piece above exactly as it was.
  const presentation = content.presentation || null;
  let floatingCtaHtml = '';
  let presentationCss = () => '';
  if (!isDefaultPresentation(presentation)) {
    const interactive = presentation.ctaMode === 'interactive';
    const sidebar = hasSidebar(presentation);
    let articleSections = sectionsHtml;
    const tocEntries = [];
    if (sidebar) {
      const nextId = makeHeadingIdFactory();
      articleSections = filterFaqLikeSections(placeImagesInSections(content.sections, content.images))
        .map((s) => {
          const level = ['h2', 'h3', 'h4'].includes(s.level) ? s.level : 'h2';
          const id = nextId(s.heading);
          if (level === 'h2') tocEntries.push({ id, text: s.heading });
          return `<section class="pseo-section">\n<${level} id="${escapeHtml(id)}">${escapeHtml(s.heading)}</${level}>\n${stripStatMarkers(s.bodyHtml || '')}\n</section>`;
        })
        .join('\n');
    }
    // One CTA only: floating replaces the end-of-article CTA (interactive
    // questions stay at the end, without a second button).
    let endCta = ctaHtml;
    if (presentation.cta === 'floating') endCta = interactive ? buildCtaCardHtml(content.cta, { interactive, className: 'pseo-cta-interactive', includeBody: false, includeButton: false }) : '';
    else if (interactive) endCta = buildCtaCardHtml(content.cta, { interactive, className: 'pseo-cta-interactive' });
    if (presentation.cta === 'floating') floatingCtaHtml = buildFloatingCtaHtml(content.cta, 'Learn more', { side: presentation.toc === 'left' ? 'right' : 'left' });
    const articleBody = [articleSections, faqHtml, conclusionHtml, referencesHtml, resourceCtaHtml, endCta].filter(Boolean).join('\n');
    if (sidebar) {
      // The site-wrapped template has <base href="https://site/">, which
      // resolves "#id" against the homepage. Link to this page's own public
      // path instead (from the canonical URL); a one-line progressive
      // enhancement keeps the visitor's exact URL (query string included).
      const baseHref = pageChrome(siteProfile)?.assetBaseUrl || null;
      let pageHref = '';
      if (baseHref) {
        try {
          pageHref = new URL(canonicalUrl).pathname;
        } catch {
          console.warn('[pseo:static-renderer] sidebar TOC: page has a <base href> but no canonical URL — TOC links rely on the in-page script');
        }
        floatingCtaHtml += `\n<script>document.querySelectorAll('.pseo-toc-nav a[href*="#"]').forEach(function(a){var h=a.getAttribute('href');a.setAttribute('href',location.pathname+location.search+h.slice(h.indexOf('#')));});</script>`;
      }
      sectionsHtml = wrapWithSidebar(presentation.toc, buildSidebarHtml(presentation, buildTocNavHtml(tocEntries, { pageHref }), content.cta), articleBody);
    } else {
      sectionsHtml = articleBody;
    }
    faqHtml = conclusionHtml = referencesHtml = resourceCtaHtml = ctaHtml = '';
    presentationCss = (scope, accent) =>
      `\n${sidebar ? `  ${scope}:has(.pseo-layout) { max-width: 1200px; }\n` : ''}${buildLayoutCss(scope, { accent })}`;
  }

  const publishedAt = new Date().toISOString();
  const articleJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: title,
    description,
    datePublished: publishedAt,
    ...(companyName ? { author: { '@type': 'Organization', name: companyName }, publisher: { '@type': 'Organization', name: companyName } } : {}),
  };

  const chrome = pageChrome(siteProfile);

  if (chrome) {
    // Site-aware mode: wrap generated content in the site's OWN captured
    // header/footer, link its OWN stylesheet(s)/font(s) instead of the
    // generic inline template, and resolve any remaining relative URLs
    // left in the captured markup (and the generated content's own
    // internal-link paths, correctly — both belong to the same destination
    // site) via a single <base> tag rather than rewriting every href/src by
    // hand. Captured HTML is re-sanitized here too (sanitizeCapturedHtml(),
    // websiteSnapshot.js) as a second, defense-in-depth layer — never trust
    // captured third-party HTML blindly, even from this codebase's own
    // earlier stage.
    // Real bug found on a real live site (motsb2b.com): its top navigation
    // is a bare <nav>, never wrapped in a <header> tag at all — so
    // headerHtml always came back empty even though extractChromeFromDom()
    // (websiteSnapshot.js) was ALREADY separately capturing a complete,
    // real, fully-styled navHtml (real logo, real branding, real menu)
    // every single time. That captured navHtml was being discarded because
    // this line only ever looked at headerHtml. Generic fix, not scoped to
    // any one site: prefer a real captured <header>, then a real captured
    // <nav>, and only fall back to the fully generated placeholder header
    // when NEITHER was found for a given site.
    const headerHtml = chrome.headerHtml
      ? sanitizeCapturedHtml(chrome.headerHtml)
      : chrome.navHtml
        ? sanitizeCapturedHtml(chrome.navHtml)
        : buildFallbackHeaderHtml(chrome, companyName);
    const footerHtml = sanitizeCapturedHtml(chrome.footerHtml || '');
    const stylesheetLinks = chrome.shell ? renderShellHead(chrome.shell, { cssHref: shellCssHref, analytics }) : buildChromeStylesheetLinks(chrome);
    const wrap = chrome.shell ? renderShellWrappers(chrome.shell) : { open: '', close: '' };
    const htmlAttrs = chrome.shell ? attrsHtml({ lang: 'en', ...chrome.shell.htmlAttrs }) : ' lang="en"';
    const bodyAttrs = chrome.shell ? attrsHtml(chrome.shell.bodyAttrs) : '';
    const baseTag = chrome.assetBaseUrl ? `<base href="${escapeHtml(chrome.assetBaseUrl)}/" />` : '';
    // Accent color — matches the destination site's own real brand color
    // (websiteSnapshot.js's detectAccentColor(), always returned as a
    // normalized "rgb(r, g, b)" string) instead of a generic default, so the
    // CTA button/hero border never visibly clash with a site's own header
    // button (confirmed via a real screenshot: motsb2b.com's real button is
    // red/orange, this template's old hardcoded button was indigo).
    //
    // FIX (root cause of "generated pages are always blue," confirmed via a
    // real project, quickicp.com): detectAccentColor() reads colors from
    // inline style attributes / literal color values in captured markup —
    // it has no Tailwind-utility-class parser, so a site whose color comes
    // from classes like `bg-indigo-600` (quickicp.com does exactly this)
    // never yields a detected accentColor at all, and every page for that
    // site fell back to this literal. The fallback itself was the same
    // indigo-family value ('rgb(99, 102, 241)') every time — a hardcoded
    // brand-looking color masquerading as a neutral default. Changed to a
    // true neutral (zinc-800, hue-free — never reads as "blue" or as any
    // other brand color) so a page with no detected site color looks
    // deliberately neutral/professional instead of accidentally on-brand
    // for a color the site never actually chose. This does NOT touch the
    // detection logic itself (websiteSnapshot.js's detectAccentColor() is
    // publishing/business logic, out of scope here) — only what this
    // renderer falls back to when detection legitimately finds nothing.
    const accentColor = chrome.accentColor || '#27272a';
    // FIX (root cause of a solid dark/charcoal CTA background on sites where
    // no accent color could be detected, e.g. quickicp.com — see
    // accentColor's own comment above: it uses Tailwind utility classes, not
    // literal color values, so detectAccentColor() finds nothing and this
    // falls back to the neutral '#27272a' hex literal). The tint conversion
    // below previously only handled detectAccentColor()'s own "rgb(r, g, b)"
    // output format (a plain string .replace() swapping "rgb(" for "rgba("
    // and ")" for ", 0.08)"); against a hex string like '#27272a' neither
    // replace matches, so accentColorTint silently stayed the FULLY OPAQUE
    // fallback color instead of an 8%-opacity tint — the CTA section's
    // background was then rendered as a solid dark charcoal box, with no
    // explicit text color set on its heading/paragraph (both correctly
    // inherit the destination site's own text color), producing the reported
    // dark-on-dark illegible contrast. toRgbaTint() below handles both
    // formats accentColor can actually be in, so the fallback now renders as
    // the same light neutral tint the non-chrome-wrapped fallback template
    // already uses for its own .pseo-cta background (#f4f4f5) — no new color
    // invented, just the existing accent value correctly converted.
    const accentColorTint = toRgbaTint(accentColor, 0.08);
    // designTokens (websiteSnapshot.js's extractDesignTokens() — inline
    // style="..." attributes on captured chrome — merged with
    // resolveDesignColorsFromCss()'s later addition: the site's OWN linked
    // stylesheet's :root custom properties, e.g. --brand-bg/--text-primary,
    // used only when the inline-attribute pass found nothing). Applied
    // narrowly, scoped to .pseo-generated-content only (never :root/body —
    // see the comment on that rule below, "must never override [the site's
    // own stylesheet]"): a font-family override, a border-radius bucket on
    // the two CTA-style buttons, and now background-color/color, each
    // independently applied only when a real value was actually found for
    // that specific field — still real-or-omitted throughout, never
    // invented. backgroundColor/bodyTextColor were previously left
    // deliberately unwired here because their ONLY source at the time was a
    // single stray inline style="..." attribute (a weak, single-element
    // signal for a whole-page color choice) — now that a genuine :root-level
    // design-token source also feeds these same two fields (a real,
    // page-wide brand declaration, not a stray element), wiring them in is
    // safe; the stray-inline-style case remains exactly as weak a signal as
    // before, it just now shares the field with a stronger one.
    const tokens = chrome.designTokens || {};
    const bodyFontFamily = tokens.bodyFontFamily || null;
    const headingFontFamily = tokens.headingFontFamily || bodyFontFamily;
    const ctaBorderRadius = tokens.borderRadiusHint === 'sharp' ? '4px' : tokens.borderRadiusHint === 'rounded' ? '0.75rem' : null; // 'pill'/null both keep this template's own existing 999px default
    const contentBackgroundColor = tokens.backgroundColor || null;
    const contentTextColor = tokens.bodyTextColor || null;

    const html = `<!doctype html>
<html${htmlAttrs}>
<head>
${baseTag}
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}" />
${canonicalTag}
<script type="application/ld+json">${JSON.stringify(articleJsonLd).replace(/</g, '\\u003c')}</script>
${renderFaqJsonLd(content.faq)}
${stylesheetLinks}
<style>
  /* Only the generated-content region is styled here — the site's own
     linked stylesheet(s) above already style the captured header/footer,
     and this must never override that (no :root/body-level rules here,
     unlike the fallback template below). */
  /* FIX (H1 hidden behind the destination site's own header): the captured
     headerHtml/navHtml above is rendered as a real sibling element directly
     before this <main>, and on a real site that header is very often
     position:fixed/sticky in the SITE'S OWN linked stylesheet — confirmed
     the exact same failure mode renderPage.js already had to fix for
     internally-hosted pages (see that file's buildContainerStyle(), which
     uses this same 7rem value for this same reason). The previous 3rem here
     was never enough clearance for a real fixed header, so the H1 rendered
     partly or fully underneath it. readSite/websiteSnapshot don't measure a
     captured header's actual rendered height (no reliable way to do that
     from markup alone), so — matching renderPage.js's own already-proven
     fix — this uses a fixed, generous value in the same 7rem range rather
     than a detected one; on a site whose header is normal-flow (not fixed),
     this just reads as extra breathing room, not a bug. */
  .pseo-generated-content { max-width: 760px; margin: 0 auto; padding: 7rem 1.5rem 4rem; font-size: 1.125rem; line-height: 1.75;${bodyFontFamily ? ` font-family: ${bodyFontFamily};` : ''}${contentBackgroundColor ? ` background-color: ${contentBackgroundColor};` : ''}${contentTextColor ? ` color: ${contentTextColor};` : ''} }
  .pseo-generated-content .pseo-hero { border-left: 3px solid ${accentColor}; padding-left: 1rem; margin-bottom: 2.5rem; }
  /* font-weight is explicit on every heading rule below, not left to the
     browser default — confirmed on a real live page that the destination
     site's OWN linked stylesheet (Tailwind's Preflight base layer) sets
     h1-h6 { font-weight: inherit }, which silently strips the default bold
     weight from every heading in this content region. A class-qualified
     selector here already wins on specificity over that bare-tag Preflight
     rule, so declaring the weight explicitly is enough — no !important
     needed. */
  .pseo-generated-content .pseo-hero h1 { font-size: clamp(1.75rem, 4vw, 2.5rem); font-weight: 700; margin: 0 0 1rem;${headingFontFamily ? ` font-family: ${headingFontFamily};` : ''} }
  /* Paragraph spacing — confirmed missing on a real live page (quickicp.com):
     the destination site's own stylesheet zeroes paragraph margin entirely
     (p{margin:0;padding:0}, part of the same Tailwind reset that strips
     heading bold-weight), so generated paragraphs ran together with no
     visible gap between them at all. This is the one rule that was missing
     from this fix the first time — headings/tables were covered, plain <p>
     spacing wasn't. */
  .pseo-generated-content p { margin: 0 0 ${PSEO_PARAGRAPH_SPACING}; }
  /* List spacing — confirmed missing entirely (no rule at all previously):
     the same destination-site reset that zeroes paragraph margin typically
     also strips list margin/padding, so a generated <ul>/<ol> ran together
     with no indent and no gap from surrounding paragraphs. */
  .pseo-generated-content ul,
  .pseo-generated-content ol { margin: 0 0 ${PSEO_PARAGRAPH_SPACING}; padding-left: 1.5rem; }
  .pseo-generated-content ul { list-style: disc; }
  .pseo-generated-content ol { list-style: decimal; }
  .pseo-generated-content li { margin-bottom: 0.5rem; }
  .pseo-generated-content .pseo-section { margin: 2.5rem 0; }
  .pseo-generated-content .pseo-section h2 { font-size: 1.5rem; font-weight: 700; border-bottom: 2px solid ${THEME_LINE}; padding-bottom: 0.4rem; }
  .pseo-generated-content .pseo-section h3 { font-size: 1.2rem; font-weight: 700; }
  .pseo-generated-content .pseo-faq { margin-top: 3rem; }
  .pseo-generated-content .pseo-references { margin-top: 3rem; }
  /* FAQ + CTA heading font-weight — confirmed missing on a real live page:
     the earlier heading fix only covered .pseo-section h2/h3, not these two
     other headings (same "Frequently Asked Questions"/CTA headline text,
     just living under a different class), so both were still silently
     stripped of bold weight by the same Preflight h1-h6{font-weight:inherit}
     reset described above. */
  .pseo-generated-content .pseo-faq h2 { font-size: 1.5rem; font-weight: 700; }
  .pseo-generated-content .faq-item { border: 1px solid ${THEME_LINE}; border-radius: 0.75rem; padding: 0.9rem 1.1rem; margin-bottom: 0.75rem; }
  .pseo-generated-content .faq-item summary { cursor: pointer; font-weight: 600; }
  .pseo-generated-content .faq-answer { margin-top: 0.6rem; }
  .pseo-generated-content .pseo-cta { margin-top: 3rem; padding: 2rem; border-radius: 1rem; background: ${accentColorTint}; text-align: center; }
  .pseo-generated-content .pseo-cta h2 { font-size: 1.5rem; font-weight: 700; }
  .pseo-generated-content .pseo-cta-button { display: inline-block; margin-top: 1rem; padding: 0.7rem 1.6rem; border-radius: ${ctaBorderRadius || '999px'}; background: ${accentColor}; color: #fff; text-decoration: none; font-weight: 600; cursor: pointer; transition: opacity 0.2s ease; }
  .pseo-generated-content .pseo-cta-button:hover { opacity: 0.9; }
  .pseo-generated-content .pseo-resource-cta { margin-top: 2.5rem; padding-top: 1.5rem; border-top: 1px solid ${THEME_LINE}; }
  .pseo-generated-content .pseo-resource-cta p { margin: 0; }
  .pseo-generated-content .pseo-resource-cta-button { display: inline-block; padding: 0.3rem 0.85rem; margin: 0 0.15rem; border-radius: ${ctaBorderRadius || '999px'}; border: 1.5px solid ${accentColor}; color: ${accentColor}; font-weight: 600; font-size: 0.9em; text-decoration: none; cursor: pointer; transition: background-color 0.2s ease, color 0.2s ease; }
  .pseo-generated-content .pseo-resource-cta-button:hover { background-color: ${accentColor}; color: #fff; }
  /* Table CSS — confirmed missing entirely before this change. The
     destination site's own stylesheet (Tailwind Preflight) sets a bare
     table { border-collapse: collapse } with no visible border/padding of
     its own, so an AI-written <table> (already correct, semantic
     <thead>/<tbody>/<th>/<td> markup — contentWriter.js needs no change)
     rendered completely bare without these rules. */
  .pseo-generated-content table { width: 100%; border-collapse: collapse; margin: 1.75rem 0; font-size: 0.95rem; }
  .pseo-generated-content th,
  .pseo-generated-content td { border: 1px solid ${THEME_LINE}; padding: 0.65rem 0.9rem; text-align: left; vertical-align: top; }
  .pseo-generated-content thead th { background: ${THEME_WASH}; font-weight: 700; }
  /* Form-control reset — confirmed via real computed styles on a live page
     (a contentWriter.js-generated illustrative calculator uses plain
     semantic <form>/<fieldset>/<legend>/<input> markup, with no class of its
     own for either this stylesheet or the destination site's own CSS to
     target). Neither layer styles these tags at all, so they were rendering
     with the raw browser default — confirmed on a real page: <fieldset>
     computed to 'border: 2px groove rgb(240, 240, 240)' (no background —
     the "light-gray panel" is this default groove border's own two-tone
     bevel, not a fill color), reading as an unintended boxed panel with no
     visual relationship to the destination site's own design. 'min-width: 0'
     isn't decorative — it neutralizes <fieldset>'s own default
     'min-width: min-content', a well-known browser layout quirk (can cause
     overflow in a constrained container) unrelated to appearance.
     'font: inherit' on the form-control tags is the same minimal,
     non-opinionated normalize every common CSS reset (including the
     destination site's own Tailwind Preflight) already applies elsewhere —
     it only stops a control from rendering in the OS-default UI font
     instead of matching the surrounding generated prose; no new visual
     language is added anywhere in this block. */
  .pseo-generated-content fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
  .pseo-generated-content legend { padding: 0; }
  .pseo-generated-content input,
  .pseo-generated-content select,
  .pseo-generated-content textarea,
  .pseo-generated-content button { font: inherit; }
${buildStaticArticleCss('.pseo-generated-content', { accent: accentColor, link: readableLinkColor({ accent: chrome.accentColor, background: contentBackgroundColor }), text: contentTextColor, headingFont: headingFontFamily })}${presentationCss('.pseo-generated-content', accentColor)}
</style>
</head>
<body${bodyAttrs}>${wrap.open}
${headerHtml}
<main class="pseo-generated-content prose">
  <div class="pseo-hero">
    <h1>${escapeHtml(h1Title)}</h1>
  </div>
  ${sectionsHtml}
  ${faqHtml}
  ${conclusionHtml}
  ${referencesHtml}
  ${resourceCtaHtml}
  ${ctaHtml}
</main>${floatingCtaHtml}
${footerHtml}${wrap.close}
</body>
</html>`;

    return { html, fileSlug, title, usedExternalChrome: true };
  }

  // Fallback — fully self-contained, byte-identical to this function's
  // original (pre-site-aware-rendering) output. Every existing caller with
  // no siteProfile, or a siteProfile with no usable externalChrome (e.g.
  // githubTargetPublisher.js's own fallback path when repo structure can't
  // be detected, or an external site whose chrome couldn't be captured at
  // all), keeps getting exactly this.
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}" />
${canonicalTag}
<script type="application/ld+json">${JSON.stringify(articleJsonLd).replace(/</g, '\\u003c')}</script>
${renderFaqJsonLd(content.faq)}
<style>
  :root { color-scheme: light; }
  /* Body copy size — previously unset, inheriting the ~16px browser
     default, which read small next to the deliberately large heading sizes
     below. Headings all already set their own explicit font-size (h1/h2/h3
     rules further down), so raising the shared body base size here only
     affects paragraphs/lists/FAQ answers/CTA copy — heading sizes are
     completely unaffected by this cascade. */
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1e293b; background: #ffffff; font-size: 1.125rem; line-height: 1.75; }
  /* This fallback template (no captured site chrome to clear, so no extra
     top padding is needed the way the chrome-wrapped template above needs
     — see its own comment) never had a top-padding overlap problem; the
     issue here was paragraph/list spacing, fixed below. */
  .pseo-page { max-width: 760px; margin: 0 auto; padding: 3rem 1.5rem 4rem; }
  /* FIX: this rule was missing entirely — paragraphs had no explicit margin
     at all and relied purely on the browser's UA-default <p> spacing, which
     read as visibly cramped next to this page's deliberately large
     font-size/line-height. Confirmed as a real gap: the chrome-wrapped
     template above already had this exact rule, this one never did. */
  .pseo-page p { margin: 0 0 ${PSEO_PARAGRAPH_SPACING}; }
  .pseo-page ul,
  .pseo-page ol { margin: 0 0 ${PSEO_PARAGRAPH_SPACING}; padding-left: 1.5rem; }
  .pseo-page ul { list-style: disc; }
  .pseo-page ol { list-style: decimal; }
  .pseo-page li { margin-bottom: 0.5rem; }
  /* Table CSS — this fallback template never had this rule at all (unlike
     the chrome-wrapped template above, which already needed it to correct
     for a destination site's OWN stylesheet stripping default table
     borders/padding — see that template's own comment on this exact rule).
     This template has no destination stylesheet to fight, but an AI-written
     <table> (contentWriter.js already emits correct, semantic <thead>/
     <tbody>/<th>/<td> markup) still needs SOME styling — a bare browser-
     default <table> has no visible borders or cell padding at all, which is
     exactly the gap this closes. Same rule set as the chrome-wrapped
     template's own table CSS, just unprefixed to match this template's own
     existing convention (every other selector here is bare, not scoped
     under .pseo-page, since this template has no external stylesheet to
     avoid colliding with). */
  .pseo-page table { width: 100%; border-collapse: collapse; margin: 1.75rem 0; font-size: 0.95rem; }
  .pseo-page th,
  .pseo-page td { border: 1px solid #e2e8f0; padding: 0.65rem 0.9rem; text-align: left; vertical-align: top; }
  .pseo-page thead th { background: #f8fafc; font-weight: 700; }
  /* Form-control reset — same rationale/scope as the chrome-wrapped
     template's own identical rule above (this template has no destination
     stylesheet to fight, but the browser's own default <fieldset> groove
     border/spacing is unrelated to either layer and unstyled by design
     until now). See that template's own comment for the full explanation. */
  .pseo-page fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
  .pseo-page legend { padding: 0; }
  .pseo-page input,
  .pseo-page select,
  .pseo-page textarea,
  .pseo-page button { font: inherit; }
  /* FIX (root cause of "generated pages are always blue"): this was a
     hardcoded indigo literal used unconditionally on EVERY page that falls
     back to this fully self-contained template (no site branding to match
     at all, by definition — see usableExternalChrome() above) — not a
     detected brand color, just a hardcoded default masquerading as one.
     Changed to a true neutral (zinc-800) so a page with no known site
     branding looks deliberately neutral/professional rather than
     accidentally shipping with an indigo/blue theme no one configured. */
  .pseo-hero { border-left: 3px solid #27272a; padding-left: 1rem; margin-bottom: 2.5rem; }
  .pseo-hero h1 { font-size: clamp(1.75rem, 4vw, 2.5rem); margin: 0 0 1rem; }
  .pseo-section { margin: 2.5rem 0; }
  .pseo-section h2 { font-size: 1.5rem; border-bottom: 2px solid #e2e8f0; padding-bottom: 0.4rem; }
  .pseo-section h3 { font-size: 1.2rem; }
  .pseo-faq { margin-top: 3rem; }
  .pseo-references { margin-top: 3rem; }
  .faq-item { border: 1px solid #e2e8f0; border-radius: 0.75rem; padding: 0.9rem 1.1rem; margin-bottom: 0.75rem; }
  .faq-item summary { cursor: pointer; font-weight: 600; }
  .faq-answer { margin-top: 0.6rem; color: #334155; }
  .pseo-cta { margin-top: 3rem; padding: 2rem; border-radius: 1rem; background: #f4f4f5; text-align: center; }
  .pseo-cta-button { display: inline-block; margin-top: 1rem; padding: 0.7rem 1.6rem; border-radius: 999px; background: #27272a; color: #fff; text-decoration: none; font-weight: 600; cursor: pointer; transition: opacity 0.2s ease; }
  .pseo-cta-button:hover { opacity: 0.9; }
  .pseo-resource-cta { margin-top: 2.5rem; padding-top: 1.5rem; border-top: 1px solid #e2e8f0; color: #64748b; }
  .pseo-resource-cta p { margin: 0; }
  .pseo-resource-cta-button { display: inline-block; padding: 0.3rem 0.85rem; margin: 0 0.15rem; border-radius: 999px; border: 1.5px solid #27272a; color: #27272a; font-weight: 600; font-size: 0.9em; text-decoration: none; cursor: pointer; transition: background-color 0.2s ease, color 0.2s ease; }
  .pseo-resource-cta-button:hover { background-color: #27272a; color: #fff; }
  .pseo-meta { color: #64748b; font-size: 0.85rem; margin-bottom: 0.5rem; }
${buildStaticArticleCss('.pseo-page', { accent: '#27272a', link: readableLinkColor(), text: null, headingFont: null })}${presentationCss('.pseo-page', '#27272a')}
</style>
</head>
<body>
<main class="pseo-page">
  <div class="pseo-meta">Published ${escapeHtml(publishedAt.slice(0, 10))}${companyName ? ` &middot; ${escapeHtml(companyName)}` : ''}</div>
  <div class="pseo-hero">
    <h1>${escapeHtml(h1Title)}</h1>
  </div>
  ${sectionsHtml}
  ${faqHtml}
  ${conclusionHtml}
  ${referencesHtml}
  ${resourceCtaHtml}
  ${ctaHtml}
</main>${floatingCtaHtml}
</body>
</html>`;

  return { html, fileSlug, title };
}
