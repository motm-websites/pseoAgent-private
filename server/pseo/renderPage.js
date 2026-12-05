import path from 'node:path';
import { renderRelatedPagesHtml, linkablePages } from './relatedPages.js';
import { toTitleCase } from './staticPageRenderer.js';
import { resolveColorExpr } from './themeResolution.js';
import { sanitizeReferences, referenceLabel, isReferencesHeading, REFERENCES_HEADING } from './sourceClassifier.js';
import { placeImagesInSections } from './imagePlacement.js';
import { applyStatCitations, stripStatRefs, renderDataSourcesHtml } from './statCitations.js';
import { isDefaultPresentation, hasSidebar, buildTocNavHtml, buildSidebarHtml, buildCtaCardHtml, buildFloatingCtaHtml, buildLayoutCss } from './pageLayout.js';

// Re-exported for backward compatibility — this module's own tests
// (renderPage.test.js) and any other existing importer keep working
// unchanged. The actual implementation (plus the font-family/dimension
// resolvers this file now also uses) lives in themeResolution.js — see that
// module's own header comment for why: one centralized place for "is this
// raw token value safe to emit as CSS," shared by every renderer that needs
// it, never duplicated per-renderer again.
export { resolveColorExpr };

const LOG = '[pseo:render-page]';

// Repo/import paths are always forward-slash, regardless of the host OS this
// server happens to run on (dev is Windows per this  project's environment,
// but GitHub paths and JS import specifiers are never backslash) — path.posix
// specifically, never the OS-dependent `path` methods, everywhere below.

function slugify(input) {
  return (input || 'untitled')
    .toString()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'untitled';
}

function toPascalCase(slug) {
  return slug
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join('');
}

// e.g. "lead-generation-for-manufacturing" -> "LeadGenerationForManufacturingPage"
function componentNameFromSlug(rawSlug) {
  const slug = slugify(rawSlug);
  let pascal = toPascalCase(slug) || 'Untitled';
  if (/^[0-9]/.test(pascal)) pascal = `Page${pascal}`; // a JS identifier can't start with a digit
  return /page$/i.test(pascal) ? pascal : `${pascal}Page`;
}

function toAbsolute(appDir, relPath) {
  return appDir ? `${appDir}/${relPath}` : relPath;
}

// "src/components" -> "src/pages"; "src/Components" -> "src/Pages" (matches
// the sibling folder's casing convention). siteProfile doesn't track an
// actually-observed pages directory (readSite.js never looked for one) —
// this is the best inference available from what it does track
// (componentConventions.componentsDir), falling back to the extremely
// common "src/pages" convention if that's not known either.
function inferPagesDir(siteProfile) {
  const componentsDir = siteProfile?.componentConventions?.componentsDir;
  if (componentsDir) {
    const idx = componentsDir.lastIndexOf('/');
    const base = idx === -1 ? '' : componentsDir.slice(0, idx);
    const leaf = idx === -1 ? componentsDir : componentsDir.slice(idx + 1);
    const pagesLeaf = leaf === leaf.toLowerCase() ? 'pages' : 'Pages';
    return base ? `${base}/${pagesLeaf}` : pagesLeaf;
  }
  return 'src/pages';
}

// Relative import specifier from one repo-root-relative file path to
// another, extension stripped (a real TS/JS import never includes it).
// Exported for the (temporary) Insights-hub demo endpoint in
// pseoRoutes.js — same repo-relative-path-to-import-specifier logic, no
// reason to reimplement it a second time.
export function relativeImportPath(fromFilePath, toFilePathWithExt) {
  const fromDir = path.posix.dirname(fromFilePath);
  const toNoExt = toFilePathWithExt.replace(/\.(tsx|ts|jsx|js)$/, '');
  let rel = path.posix.relative(fromDir, toNoExt);
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

function stripHtml(html) {
  return (html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

// Prevents a literal `</script>` inside the JSON from closing the tag early
// — the standard escape for embedding JSON inside an HTML <script> element.
function safeJsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

// The one escaping strategy used everywhere a dynamic value is embedded into
// the generated TSX, whether as a JSX expression child (`{jsExpr(x)}`) or a
// dangerouslySetInnerHTML value (`{{ __html: jsExpr(html) }}`) — JSON.stringify
// produces a valid, fully-escaped JS string literal either way, so there's
// exactly one rule to remember instead of a different escaping scheme per
// context.
function jsExpr(value) {
  return JSON.stringify(value ?? '');
}

// Deliberately never returns 'h1' — the page's H1 is content.meta.title,
// rendered once in the hero (see heroTsx below); an outline/section entry
// must never produce a second literal <h1>, even if an older/malformed
// blueprint still has an h1-level entry that filterOutlineSections()
// (contentWriter.js) somehow missed. A hard rule here, not just an
// assumption that upstream generation always behaves.
function safeHeadingTag(level) {
  return level === 'h3' ? level : 'h2';
}

// "lead-generation" -> "Lead Generation" — same small humanizer publishPage.js
// uses for the posts-array `category` field, duplicated here rather than
// cross-imported (renderPage.js has no other reason to depend on
// publishPage.js, and this is a 4-line utility — same small
// per-file-helper convention already used elsewhere in server/pseo/).
function humanizeWords(str) {
  return String(str || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// Same ~200wpm estimate publishPage.js uses for the posts-array `readTime`
// field — this is what the article header's own meta row displays.
function estimateReadTimeMinutes(wordCount) {
  return Math.max(1, Math.round((wordCount || 0) / 200));
}

function formatDisplayDate(date) {
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

// Every real, known route on this site — "/" (the homepage) plus whatever
// siteProfile.existingPages lists. Mirrors contentWriter.js's own
// buildValidPathSet() exactly (duplicated, not imported/shared — same small
// per-file-helper convention already used elsewhere in server/pseo/, e.g.
// fetchTree()/fetchFileText() duplicated between validate.js and
// readSite.js).
function buildValidPathSet(siteProfile) {
  return new Set(['/', ...linkablePages(siteProfile).map((p) => p.path)]);
}

// A path-like substring starting with "/" followed by a word character —
// deliberately requires at least one word char after the slash, so a bare
// "/" (the homepage) never matches this on its own.
const EMBEDDED_PATH_RE = /\/[a-zA-Z0-9][a-zA-Z0-9\-/]*/;

// content.cta.primaryActionPath is often free text, not a clean route —
// confirmed on real generated pages, e.g. "Book a discovery call — /contact"
// — contentWriter.js's own normalization only catches an exact-match
// path/anchor, not a real route embedded in a longer sentence. Tries, in
// order: the value as-is if it's already a real route (never bare "/" — a
// CTA should never point to the homepage); a /-prefixed path extracted from
// within the string, if that extracted candidate is itself a real route;
// otherwise "/contact" (not "/"), regardless of whether that page is
// confirmed to exist — logged either way so a missing/wrong contact page is
// at least visible in the logs.
function resolveCtaPath(rawPath, validPaths) {
  if (typeof rawPath === 'string') {
    const trimmed = rawPath.trim();
    if (trimmed !== '/' && validPaths.has(trimmed)) return trimmed;

    const match = rawPath.match(EMBEDDED_PATH_RE);
    if (match && validPaths.has(match[0])) return match[0];
  }
  console.log(`${LOG} CTA primaryActionPath "${rawPath}" isn't a recognized route — falling back to "/contact"`);
  return '/contact';
}

// Every [STAT: ...] marker (left in place by contentWriter.js, step 4) is a
// literal "[STAT: ...]" bracket in the writer's text — confirmed on a real
// live page, it renders as raw, visibly-broken placeholder text since step 5
// (sourcing/replacing them with a real figure) hasn't been built yet. Strips
// it out of the VISIBLE html entirely rather than styling it in place —
// content.statMarkers (a separate field contentWriter.js already computes
// from the original text) still carries every occurrence for that future
// sourcing pass; this only touches what actually gets rendered. Also
// collapses the double space a removed marker typically leaves behind, and
// pulls in any leftover space before trailing punctuation/a closing
// parenthesis, so the surrounding "according to industry research"-style
// phrasing still reads as one clean sentence once the bracket text is gone.
function stripStatMarkers(html) {
  if (!html) return html;
  return html
    .replace(/\s*\[STAT:[^\]]*\]\s*/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([.,;:!?)])/g, '$1')
    .replace(/\(\s*\)/g, '')
    .trim();
}

// Shared by buildContainerStyle/buildScopedStyleBlock below — finds which of
// a list of candidate custom-property names the site's own detected theme
// tokens actually has (never assumes one exists that wasn't detected).
// Exported for the (temporary) Insights-hub demo endpoint in pseoRoutes.js,
// so its own theme-token color picking follows the exact same
// never-invent-a-token rule as every real generated PSEO page.
export function findToken(props, names) {
  return names.find((n) => props[n]) || null;
}

// Reads the normalized design profile (themeResolution.js's
// buildDesignProfile(), computed once by readSite.js's detectRepoChrome())
// instead of re-deriving anything from raw customProperties itself — this
// function's only job now is deciding WHICH CSS properties to apply and
// what to do when a given signal wasn't available, never how to validate or
// resolve a token's value (that's centralized in themeResolution.js).
// `siteProfile.designProfile` is absent for any caller that hasn't been
// updated to thread it through (e.g. this app's own internal LPB pipeline,
// CLAUDE.md — deliberately out of this pass's scope) — every field access
// below is optional-chained, so that caller keeps getting EXACTLY today's
// behavior (no color/font set at all) rather than a crash or a guessed
// value.
//
// Font-family is now applied when the profile resolved one (Step 4 of this
// pass) — previously always left alone, since no font extraction existed at
// all. Still never guesses: only a real, validated token reference is ever
// emitted (see isPlausibleFontFamilyValue()), and a caller with no profile
// or no resolved font gets the exact previous behavior (inherits whatever
// the site's own global CSS already sets).
//
// CRITICAL fix: a 2rem top padding left the H1 rendering straight under (and
// partly behind) a fixed/sticky navbar — confirmed on the real site's own
// per-post template (InsightsPostPage.tsx), whose top-level wrapper uses
// `pt-32` (8rem) specifically to clear its own fixed header, and whose
// listing page uses `pt-36` (9rem) the same way. readSiteProfile doesn't
// track the navbar's actual rendered height (there's no reliable way to
// measure that from source alone), so this uses a fixed value in that same
// 7-9rem range rather than a detected one — generous top clearance is a safe
// default even on a site with a normal-flow (non-fixed) header, where it
// just reads as a bit more breathing room, not a bug. Container max-width
// stays the existing hardcoded 72ch — no reliable, generic container-width
// signal exists (designProfile.container.maxWidth is a permanent null hook,
// see buildDesignProfile()'s own comment), so there is nothing to prefer
// over it.
function buildContainerStyle(siteProfile) {
  const profile = siteProfile?.designProfile;
  const style = { maxWidth: profile?.container?.maxWidth || '72ch', margin: '0 auto', padding: '7rem 1rem 2rem', lineHeight: 1.6 };
  if (profile?.colors?.foreground) style.color = profile.colors.foreground;
  if (profile?.colors?.background) style.backgroundColor = profile.colors.background;
  if (profile?.font?.family) style.fontFamily = profile.font.family;
  return style;
}

function styleObjectToTsx(styleObj) {
  const entries = Object.entries(styleObj).map(([k, v]) => `${k}: ${jsExpr(v)}`);
  return `{{ ${entries.join(', ')} }}`;
}

// The site's plain CSS stylesheet has no idea what .pseo-content/
// pseo-cta-button/pseo-faq-item are (this renderer invented those class
// names) — without this, injected content (via dangerouslySetInnerHTML) has
// no heading hierarchy at all, since the site's own global styles never
// reach it: h1/h2/h3/p all render identically. This block is what actually
// gives the page a designed look — scoped entirely under `.pseo-content`
// (the class on <main>, see mainTsx below) so it never leaks out and affects
// the rest of the site.
//
// Typography SCALE (sizes/weights/line-heights) is still a fixed, sane
// prose scale — no reliable, generic typography-scale signal exists via CSS
// custom-property scanning (confirmed against a real repo: heading sizes
// live as Tailwind utility classes on individual elements, never as a
// reusable --font-size-* token), so there's nothing safe to detect there;
// this stays a deliberate, documented hardcoded choice, same reasoning
// buildContainerStyle already uses for maxWidth/padding/lineHeight. Font
// FAMILY, colors, and border-radius all now come from the normalized design
// profile (themeResolution.js's buildDesignProfile(), computed once by
// readSite.js) instead of this function re-deriving anything from raw
// customProperties — this function's only remaining job is choosing the
// FALLBACK for each role when the profile has nothing (a rendering/design
// decision, not a value-resolution one), and assembling the actual CSS
// template. Fallback colors are used as literal values directly — never
// nested inside a var() chain referencing a token already confirmed
// unusable. `cardBgVar`/`borderVar` keep the same rgba-on-dark fallback
// this renderer has always used when nothing is detected (CLAUDE.md §6/§8's
// theme instructions — sites this pipeline itself generates default to a
// dark theme, so a subtle white overlay reads as "a shade lighter than the
// page"); a real detected card/border token always wins over that fallback
// when present.
function buildScopedStyleBlock(siteProfile) {
  const profile = siteProfile?.designProfile;

  const primaryVar = profile?.colors?.primary || '#27272a';
  const primaryFgVar = profile?.colors?.primaryForeground || '#ffffff';
  const foregroundVar = profile?.colors?.foreground || 'inherit';
  const mutedVar = profile?.colors?.mutedForeground || 'inherit';
  const cardBgVar = profile?.colors?.card || 'rgba(255,255,255,0.04)';
  const borderVar = profile?.colors?.border || 'rgba(255,255,255,0.12)';
  // Font-family (Step 4) — a real resolved token wins; with none detected,
  // this stays empty and the existing behavior (inherit from the page's own
  // body/Layout CSS) is unchanged, byte-for-byte, via the ternary below.
  const fontFamilyDecl = profile?.font?.family ? `font-family: ${profile.font.family};\n  ` : '';
  // Border radius (Step 5) — a real detected scale wins per slot; each
  // fallback below is EXACTLY this file's own previous hardcoded literal
  // for that element, so a repo with no radius tokens renders byte-identical
  // to before. Card-like containers (FAQ items, the table-of-contents box,
  // the CTA section) prefer the larger end of a real scale (lg/xl); actual
  // buttons prefer the real button-sized radius (md) instead of the
  // previous unconditional 999px pill — this repo's own real Button
  // component (components/ui/button.tsx) uses `rounded-md`, not a pill, so
  // reusing --radius-md here is what makes a generated CTA button actually
  // match the site's real buttons rather than an arbitrary shape this
  // renderer invented. Dedicated dimension resolution (themeResolution.js's
  // resolveDimensionExpr) — never color-validation logic — decided whether
  // each of these was safe to emit in the first place.
  const cardRadius = profile?.radius?.lg || '0.75rem';
  const ctaRadius = profile?.radius?.xl || '1.5rem';
  const buttonRadius = profile?.radius?.md || '9999px';

  return `.pseo-content {
  ${fontFamilyDecl}font-size: 1.125rem;
}
.pseo-content h1 {
  font-size: clamp(2rem, 4.5vw, 3rem);
  font-weight: 700;
  line-height: 1.15;
  margin: 0 0 1rem;
  color: ${foregroundVar};
}
.pseo-content .pseo-hero {
  margin-bottom: 2.5rem;
}
.pseo-content .pseo-back-link {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  margin-bottom: 1.5rem;
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: ${primaryVar};
  text-decoration: none;
}
.pseo-content .pseo-back-link:hover {
  opacity: 0.8;
}
.pseo-content .pseo-hero-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
  margin-bottom: 1.25rem;
}
.pseo-content .pseo-category-pill {
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  padding: 0.3rem 0.9rem;
  border-radius: 9999px;
  background-color: ${cardBgVar};
  border: 1px solid ${borderVar};
  color: ${primaryVar};
}
.pseo-content .pseo-hero-metaitem {
  font-size: 0.75rem;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: ${mutedVar};
}
.pseo-content h2 {
  font-size: clamp(1.4rem, 3vw, 1.75rem);
  font-weight: 700;
  line-height: 1.25;
  margin: 3rem 0 1.25rem;
  padding-bottom: 0.6rem;
  border-bottom: 1px solid ${borderVar};
  color: ${foregroundVar};
}
.pseo-content h3 {
  font-size: clamp(1.1rem, 2vw, 1.3rem);
  font-weight: 600;
  line-height: 1.35;
  margin: 2.25rem 0 0.75rem;
  color: ${foregroundVar};
}
.pseo-content p {
  margin: 0 0 1.25rem;
  color: ${foregroundVar};
}
.pseo-content ul,
.pseo-content ol {
  margin: 0 0 1.25rem;
  padding-left: 1.5rem;
}
.pseo-content ul {
  list-style: disc;
}
.pseo-content ol {
  list-style: decimal;
}
.pseo-content li {
  margin-bottom: 0.5rem;
  color: ${foregroundVar};
}
.pseo-content li::marker {
  color: ${primaryVar};
}
.pseo-content a {
  color: ${primaryVar};
  text-decoration: underline;
  text-underline-offset: 2px;
}
.pseo-content a:hover {
  opacity: 0.85;
}
.pseo-content dl {
  margin: 0 0 1.25rem;
}
.pseo-content dt {
  font-weight: 600;
  margin-top: 1rem;
  color: ${foregroundVar};
}
.pseo-content dd {
  margin: 0.25rem 0 0;
  color: ${mutedVar};
}
.pseo-content .pseo-toc {
  margin: 0 0 2.5rem;
  padding: 1.25rem 1.5rem;
  border: 1px solid ${borderVar};
  border-radius: ${cardRadius};
  background-color: ${cardBgVar};
}
.pseo-content .pseo-toc-title {
  margin: 0 0 0.75rem;
  font-size: 0.8125rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: ${mutedVar};
}
.pseo-content .pseo-toc ul {
  margin: 0;
  padding-left: 1.25rem;
}
.pseo-content .pseo-toc li {
  margin-bottom: 0.4rem;
}
.pseo-content .pseo-toc a {
  text-decoration: none;
}
.pseo-content .pseo-toc a:hover {
  text-decoration: underline;
}
.pseo-content .pseo-faq {
  margin-bottom: 1rem;
}
.pseo-content .pseo-references {
  margin-top: 2.5rem;
}
.pseo-content .pseo-ref-list {
  list-style: none;
  padding: 0;
  margin: 0;
}
.pseo-content .pseo-ref-list li {
  margin: 0 0 0.5rem;
  line-height: 1.5;
}
.pseo-content .pseo-ref-type {
  color: #6b7280;
  font-size: 0.85em;
}
.pseo-content .pseo-faq-item {
  border: 1px solid ${borderVar};
  border-radius: ${cardRadius};
  background-color: ${cardBgVar};
  margin-bottom: 1rem;
  overflow: hidden;
  transition: border-color 0.15s ease;
}
.pseo-content .pseo-faq-item:hover {
  border-color: ${primaryVar};
}
.pseo-content .pseo-faq-item summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.1rem 1.25rem;
  font-size: 1.0625rem;
  font-weight: 600;
  color: ${foregroundVar};
  cursor: pointer;
  list-style: none;
}
.pseo-content .pseo-faq-item summary::-webkit-details-marker {
  display: none;
}
.pseo-content .pseo-faq-item summary::after {
  content: "+";
  flex-shrink: 0;
  font-size: 1.25rem;
  font-weight: 400;
  line-height: 1;
  color: ${primaryVar};
}
.pseo-content .pseo-faq-item[open] summary::after {
  content: "\\2212";
}
.pseo-content .pseo-faq-item .pseo-faq-answer {
  padding: 0 1.25rem 1.25rem;
  color: ${mutedVar};
}
.pseo-content .pseo-faq-item .pseo-faq-answer p:last-child {
  margin-bottom: 0;
}
.pseo-content .pseo-cta {
  margin-top: 3rem;
  padding: 2.75rem 2rem;
  text-align: center;
  border: 1px solid ${borderVar};
  border-radius: ${ctaRadius};
  background-color: ${cardBgVar};
}
.pseo-content .pseo-cta h2 {
  margin-top: 0;
  padding-bottom: 0;
  border-bottom: none;
}
.pseo-content .pseo-cta-download {
  color: ${mutedVar};
  font-size: 0.9375rem;
  margin-top: 0.75rem;
  margin-bottom: 0;
}
.pseo-content .pseo-cta-button {
  display: inline-block;
  margin-top: 1rem;
  padding: 0.9rem 2.25rem;
  border-radius: ${buttonRadius};
  font-weight: 700;
  font-size: 0.9375rem;
  text-decoration: none;
  background-color: ${primaryVar};
  color: ${primaryFgVar};
  cursor: pointer;
  transition: transform 0.2s ease, opacity 0.2s ease;
}
.pseo-content .pseo-cta-button:hover {
  transform: scale(1.03);
  opacity: 0.95;
}
.pseo-content .pseo-resource-cta {
  margin-top: 2.5rem;
  padding-top: 1.5rem;
  border-top: 1px solid ${borderVar};
}
.pseo-content .pseo-resource-cta p {
  margin: 0;
  font-size: 1rem;
  color: ${mutedVar};
  line-height: 1.7;
}
/* Inline "chip" button — visually distinct from the filled .pseo-cta-button
   above (outlined, not filled; sits inline within a sentence rather than a
   block-level card) while still reading as an intentional, clickable button
   rather than a plain text link. */
.pseo-content .pseo-resource-cta-button {
  display: inline-block;
  padding: 0.3rem 0.85rem;
  margin: 0 0.15rem;
  border-radius: ${buttonRadius};
  border: 1.5px solid ${primaryVar};
  font-weight: 600;
  font-size: 0.9em;
  line-height: 1.5;
  text-decoration: none;
  color: ${primaryVar};
  cursor: pointer;
  transition: background-color 0.2s ease, color 0.2s ease;
}
.pseo-content .pseo-resource-cta-button:hover {
  background-color: ${primaryVar};
  color: ${primaryFgVar};
}
.pseo-content table {
  width: 100%;
  border-collapse: collapse;
  margin: 1.75rem 0;
  font-size: 0.95rem;
}
.pseo-content th,
.pseo-content td {
  border: 1px solid ${borderVar};
  padding: 0.65rem 0.9rem;
  text-align: left;
  vertical-align: top;
}
.pseo-content thead th {
  background: ${cardBgVar};
  font-weight: 700;
}`;
}

function buildFaqSchema(faq) {
  if (!Array.isArray(faq) || !faq.length) return null;
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faq.map((f) => ({
      '@type': 'Question',
      name: f?.question || '',
      acceptedAnswer: { '@type': 'Answer', text: stripHtml(stripStatRefs(f?.answerHtml)) },
    })),
  };
}

// companyName/description/headline are the only real (non-invented) facts
// available here — datePublished is the actual render time, not a fabricated
// one. No mainEntityOfPage: that field expects a real absolute URL per
// schema.org, which isn't known at render time (siteProfile carries no live
// URL), so it's omitted rather than filled with a technically-invalid
// root-relative guess.
function buildArticleSchema({ content, companyName }) {
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: content?.meta?.title || '',
    description: content?.meta?.description || '',
    datePublished: new Date().toISOString(),
  };
  if (companyName) {
    schema.author = { '@type': 'Organization', name: companyName };
    schema.publisher = { '@type': 'Organization', name: companyName };
  }
  return schema;
}

// Deterministically builds a real .tsx page component from the
// content-writer's structured output (step 4) — step 6 of the
// page-generation pipeline (CLAUDE.md §14). Deliberately NO Claude call
// anywhere in this file: the generated file must always compile, so the
// TSX is assembled from a fixed template + escaping helpers, never an LLM's
// free-form output. Pure and synchronous — no I/O, nothing to retry/degrade.
//
// `companyName` is an intentional addition beyond the plan's exact
// signature: without it, the Article JSON-LD's `author` has no real value
// to use and would otherwise have to be fabricated or omitted outright.
// Passed through from the caller (the project's real company_name), and
// simply omitted from the schema if not provided — never invented.
// Pure — the componentName/routePath/filePath a page for this exact slug
// would use, derived from nothing but the slug + siteProfile. Extracted out
// of renderPageTsx() (which still calls this internally, unchanged) so the
// delete feature (publishPage.js's removePageFromRepo()) can compute
// EXACTLY the same three values a real render/publish would — without
// rendering a full (and, for a delete, immediately-discarded) page just to
// get them. This is what guarantees delete can never target a
// component/file/route that doesn't precisely match what publish itself
// would have produced for the same slug — no separate, potentially-drifting
// reimplementation of this path math.
export function computeSlugPaths(siteProfile, slug) {
  const componentName = componentNameFromSlug(slug);
  const routePath = `/${slugify(slug)}`;
  const appDir = siteProfile?.appDir ?? '';
  const pagesDir = inferPagesDir(siteProfile);
  const filePath = toAbsolute(appDir, `${pagesDir}/${componentName}.tsx`);
  return { componentName, routePath, filePath };
}

export function renderPageTsx({ content, blueprint, siteProfile, entry, slug, companyName }) {
  console.log(`${LOG} starting — slug="${slug}" keyword="${entry?.keyword}"`);
  content = applyStatCitations(content); // [Sn] -> source links; no-op without content.stats

  const { componentName, routePath, filePath } = computeSlugPaths(siteProfile, slug);

  // Builds one component's import line, matching whatever export shape
  // readSiteProfile actually detected for it (readSite.js's
  // detectExportShape) instead of assuming every site's Navbar/Footer/
  // Layout is a default export — confirmed false on a real site (motsb2b),
  // whose Navbar.tsx/Footer.tsx use named exports only. 'named' imports as
  // `{ <detectedName> as <localName> }` (no alias clause at all if the
  // detected name already equals localName, which is the common case) so
  // the rest of this template can keep using the hardcoded JSX tag
  // (<Navbar />, <Footer />, <Layout>) completely untouched, regardless of
  // what the component is actually exported — or even named — as on the
  // real site (this also transparently handles a differently-named
  // component, e.g. a `SiteHeader` living in Header.tsx). 'default' or
  // 'unknown' (nothing detected) fall back to the original, already-proven
  // assumption — e.g. motm-demo2's default-exported Layout.tsx — never a
  // guess where none is warranted.
  function buildComponentImport(localName, componentPath, exportInfo) {
    const importPath = relativeImportPath(filePath, componentPath);
    if (exportInfo?.style === 'named' && exportInfo.name) {
      const alias = exportInfo.name === localName ? '' : ` as ${localName}`;
      return `import { ${exportInfo.name}${alias} } from '${importPath}';`;
    }
    return `import ${localName} from '${importPath}';`;
  }

  // Three ways a site can provide chrome (readSite.js's chromeComposition):
  // 'layout-wrapper' — confirmed on a real site (motm-demo2) that pages
  // don't import Navbar/Footer directly at all, every page is wrapped in
  // one <Layout> component that provides the header/footer itself.
  // 'routing-level' — confirmed on a real site (motsb2b) that the ROUTING
  // FILE ITSELF renders chrome once, around every route — either bare
  // <Navbar />...<Switch>...<Footer /> tags, OR (also confirmed on
  // motsb2b, after its own Layout.tsx refactor) a <Layout> wrapping the
  // whole <Switch> — and no individual page (including a generated PSEO
  // one) may render its own — doing so produces a duplicate Navbar/Footer,
  // exactly the bug this branch exists to prevent. 'per-page' (the default
  // when neither of the above is confirmed) falls back to composing
  // Navbar/<main>/Footer directly inside this page — the original
  // behavior, kept only because it was never actually disproven on any
  // site, just never confirmed either.
  //
  // FIX (confirmed real, real-world bug — client-motsb2b): this used to
  // derive usesLayout from raw layoutComponentPath PRESENCE alone, ignoring
  // chromeComposition entirely — so even once readSite.js correctly
  // detected 'routing-level' composition for a Layout-wrapped routing file,
  // this would still independently treat usesLayout as true (a
  // layoutComponentPath exists) and wrap the page in its own <Layout> a
  // second time, since chromeAtRoutingLevel could never fire while
  // usesLayout was already true. chromeComposition (once readSite.js's own
  // detection is trustworthy — see that file's matching fix) is now the
  // single source of truth for which of the three modes applies; the
  // fallback to raw layoutComponentPath presence only fires for a
  // siteProfile with no chromeComposition field at all (an older caller
  // that hasn't threaded it through), preserving exactly today's prior
  // behavior for that case.
  const composition = siteProfile?.chromeComposition;
  const usesLayout = composition
    ? composition === 'layout-wrapper' && Boolean(siteProfile?.layoutComponentPath)
    : Boolean(siteProfile?.layoutComponentPath);
  const chromeAtRoutingLevel = !usesLayout && composition === 'routing-level';
  const layoutImport = usesLayout
    ? buildComponentImport('Layout', siteProfile.layoutComponentPath, siteProfile.layoutExport)
    : null;
  const navbarImport =
    !usesLayout && !chromeAtRoutingLevel && siteProfile?.headerComponentPath
      ? buildComponentImport('Navbar', siteProfile.headerComponentPath, siteProfile.headerExport)
      : null;
  const footerImport =
    !usesLayout && !chromeAtRoutingLevel && siteProfile?.footerComponentPath
      ? buildComponentImport('Footer', siteProfile.footerComponentPath, siteProfile.footerExport)
      : null;
  if (usesLayout) {
    console.log(`${LOG} using detected Layout component at ${siteProfile.layoutComponentPath}`);
  } else if (chromeAtRoutingLevel) {
    console.log(`${LOG} chrome is composed at the routing level (App.tsx wraps <Switch> in Navbar/Footer) — rendering content only, no Navbar/Footer in this page`);
  } else {
    console.log(`${LOG} no layoutComponentPath / routing-level chrome detected — falling back to raw Navbar/Footer composition`);
    if (!navbarImport) console.log(`${LOG} no headerComponentPath in siteProfile — Navbar will be omitted from the render`);
    if (!footerImport) console.log(`${LOG} no footerComponentPath in siteProfile — Footer will be omitted from the render`);
  }

  const faqSchema = buildFaqSchema(content?.faq);
  const articleSchema = buildArticleSchema({ content, companyName });
  const scopedStyleTsx = `        <style dangerouslySetInnerHTML={{ __html: ${jsExpr(buildScopedStyleBlock(siteProfile))} }} />`;

  const containerStyleTsx = styleObjectToTsx(buildContainerStyle(siteProfile));

  // Never rendered — removed per explicit client direction: no free-standing
  // paragraph between the H1 and the first H2 section, regardless of
  // content. contentWriter.js no longer generates content.answerFirst
  // either (always null going forward), but this stays unconditional so an
  // OLDER already-saved entry that still has a real value here also stops
  // showing it the next time this page is re-rendered/republished.
  const answerFirstTsx = '';

  // Hero: mirrors the site's OWN per-post template's article-header design
  // (confirmed directly by reading blogStructure.postTemplatePath on a real
  // site, motm-demo2's InsightsPostPage.tsx) — a "back to listing" link, a
  // category pill + read-time/date meta row, the H1 (there was previously
  // no visible <h1> anywhere in the rendered body at all — content?.meta?.title
  // only ever reached <title>/JSON-LD), then the lead paragraph.
  //
  // The H1 must reliably be the primary keyword/topic (entry.keyword), never
  // content.meta.title — that field is AI-generated and can drift into an
  // unrelated H2-style question (confirmed on a real production page: H1
  // came back as "What does a manufacturing growth gap look like?" instead
  // of the actual target keyword). entry.keyword is the exact same source of
  // truth `slug`/routePath below already derive the URL from — deterministic
  // title-casing, not an AI field, so it can never disagree with the URL.
  // content.meta.title/componentName remain only as a last-resort fallback
  // if entry.keyword itself is somehow missing.
  const heroTitle = toTitleCase(entry?.keyword) || content?.meta?.title || componentName;

  // "← All Insights" on the real site — kept dynamic by deriving the label
  // from blogStructure.listingRoute itself (e.g. "/insights" -> "Insights",
  // "/blog" -> "Blog") rather than hardcoding any site's section name.
  // Omitted entirely if no listing route was detected (a standalone
  // root-level page — the fallback publish path — has no "back to X"
  // destination to point at).
  const listingRoute = siteProfile?.blogStructure?.listingRoute;
  const backLinkTsx = listingRoute
    ? `        <a href={${jsExpr(listingRoute)}} className="pseo-back-link">{${jsExpr(`← All ${humanizeWords(listingRoute.replace(/^\//, ''))}`)}}</a>\n`
    : '';

  const category = humanizeWords(entry?.page_type) || 'Insights';
  const readTimeText = `${estimateReadTimeMinutes(content?.wordCountEstimate)} min read`;
  const dateText = formatDisplayDate(new Date());
  const metaRowTsx = `        <div className="pseo-hero-meta">
          <span className="pseo-category-pill">{${jsExpr(category)}}</span>
          <span className="pseo-hero-metaitem">{${jsExpr(readTimeText)}}</span>
          <span className="pseo-hero-metaitem">{${jsExpr(dateText)}}</span>
        </div>`;

  const heroTsx = `      <header className="pseo-hero">
${backLinkTsx}${metaRowTsx}
        <h1>{${jsExpr(heroTitle)}}</h1>${answerFirstTsx ? `\n${answerFirstTsx}` : ''}
      </header>`;

  // The writer (step 4) sometimes emits its own "Frequently Asked Questions"
  // section inside content.sections[] in addition to the dedicated,
  // structured content.faq array — confirmed on real generated pages: both
  // rendered, producing a duplicate FAQ block. content.faq (which also feeds
  // the FAQPage JSON-LD above) is the single source of truth; any outline
  // section that looks like a redundant FAQ heading is dropped here rather
  // than rendered a second time.
  const FAQ_HEADING_RE = /frequently asked questions|^faqs?$/i;
  // Generated page images (content.images) are placed before filtering, so
  // their section indexes match what the image planner saw.
  const allSections = placeImagesInSections(Array.isArray(content?.sections) ? content.sections : [], content?.images);
  // AI-written "References"/"Sources" sections are dropped too — the fixed
  // References section (content.references, below) is the only one rendered.
  const sections = allSections.filter((s) => !FAQ_HEADING_RE.test((s?.heading || '').trim()) && !isReferencesHeading(s?.heading));
  if (sections.length < allSections.length) {
    console.log(`${LOG} dropped ${allSections.length - sections.length} FAQ/References-like section(s) from content.sections — content.faq/content.references are the single sources of truth`);
  }

  // Anchor ids for every heading (h1/h2/h3 alike) — slugified from the
  // heading text, deduped within this one page (two sections with the same
  // heading text would otherwise collide). Only the H2-level ones feed the
  // "On this page" TOC below; H3s still get an id for direct linking/
  // accessibility even though the TOC itself only lists top-level sections.
  const usedHeadingIds = new Set();
  function makeHeadingId(text) {
    const base = slugify(text) || 'section';
    let id = base;
    let n = 2;
    while (usedHeadingIds.has(id)) {
      id = `${base}-${n}`;
      n += 1;
    }
    usedHeadingIds.add(id);
    return id;
  }

  const tocEntries = [];
  const sectionsTsx = sections
    .map((section) => {
      const tag = safeHeadingTag(section?.level);
      const headingText = section?.heading || '';
      const headingId = makeHeadingId(headingText);
      if (tag === 'h2') tocEntries.push({ id: headingId, text: headingText });
      return [
        `        <${tag} id={${jsExpr(headingId)}}>{${jsExpr(headingText)}}</${tag}>`,
        `        <div dangerouslySetInnerHTML={{ __html: ${jsExpr(stripStatMarkers(section?.bodyHtml))} }} />`,
      ].join('\n');
    })
    .join('\n\n');

  // "References & industry sources" — only from content.references,
  // re-validated (citable + https + unique, max 4). Empty → nothing.
  const references = sanitizeReferences(content?.references);
  let referencesTsx = '';
  if (references.length) {
    const refId = makeHeadingId(REFERENCES_HEADING);
    tocEntries.push({ id: refId, text: REFERENCES_HEADING });
    referencesTsx = `        <section className="pseo-references" aria-label=${jsExpr(REFERENCES_HEADING)}>
          <h2 id={${jsExpr(refId)}}>{${jsExpr(REFERENCES_HEADING)}}</h2>
          <ul className="pseo-ref-list">
${references
  .map(
    (r) =>
      `            <li><a href={${jsExpr(r.url)}} target="_blank" rel="noopener noreferrer nofollow">{${jsExpr(r.title)}}</a>{" "}<span className="pseo-ref-type">{${jsExpr(`(${referenceLabel(r.type)})`)}}</span></li>`
  )
  .join('\n')}
          </ul>
        </section>`;
  }

  // "Data sources" for verified stats (statCitations.js) — rendered with the
  // references, so every layout below that places references places it too.
  const dataSourcesHtml = [renderDataSourcesHtml(content?.stats), renderRelatedPagesHtml(content?.relatedPages)].filter(Boolean).join('\n');
  if (dataSourcesHtml) referencesTsx += `${referencesTsx ? '\n' : ''}        <div dangerouslySetInnerHTML={{ __html: ${jsExpr(dataSourcesHtml)} }} />`;

  // "On this page" — only worth showing with more than one H2 section (a
  // one-entry TOC isn't useful navigation, just noise above the fold).
  const tocTsx =
    tocEntries.length > 1
      ? `        <nav className="pseo-toc" aria-label="On this page">
          <p className="pseo-toc-title">{"On this page"}</p>
          <ul>
${tocEntries.map((e) => `            <li><a href={${jsExpr(`#${e.id}`)}}>{${jsExpr(e.text)}}</a></li>`).join('\n')}
          </ul>
        </nav>`
      : '';

  // <details>/<summary> gives a real accordion with zero JS — the browser
  // handles the open/close state (and its own [open] attribute) natively.
  const faqItems = Array.isArray(content?.faq) ? content.faq : [];
  const faqTsx = faqItems.length
    ? `        <section aria-label="Frequently Asked Questions" className="pseo-faq">
          <h2>{"Frequently Asked Questions"}</h2>
${faqItems
  .map(
    (f) => `          <details className="pseo-faq-item">
            <summary><strong>{${jsExpr(f?.question)}}</strong></summary>
            <div className="pseo-faq-answer" dangerouslySetInnerHTML={{ __html: ${jsExpr(stripStatMarkers(f?.answerHtml))} }} />
          </details>`
  )
  .join('\n')}
        </section>`
    : '';

  // Conclusion — content.conclusion (contentWriter.js's shared
  // content-generation layer, CLAUDE.md §14) — one final section, after
  // FAQ, immediately before the CTA. Reuses the same "pseo-section" class
  // every regular body section already uses, so it automatically inherits
  // this renderer's existing bold-heading/spacing styling (buildScopedStyleBlock()
  // above) with no new CSS needed.
  const conclusionHtml = content?.conclusion?.bodyHtml;
  const conclusionTsx = conclusionHtml
    ? `        <section className="pseo-section" aria-label="Conclusion">
          <h2>{"Conclusion"}</h2>
          <div dangerouslySetInnerHTML={{ __html: ${jsExpr(stripStatMarkers(conclusionHtml))} }} />
        </section>`
    : '';

  // Resource-Based CTA feature, Phase 2. content.resourceCta was ALREADY
  // hard-validated against the project's real resource_map in
  // contentWriter.js (validateResourceCta()) before ever being saved — by
  // the time it reaches this renderer, its url is a confirmed-real,
  // trusted resource URL, not something this file re-checks. Renders
  // nothing at all when null (no relevant resource for this page — a
  // normal, expected outcome, not a missing/broken CTA). Required exact
  // copy, never generated by the AI provider — this is a fixed sentence
  // template so the wording can never drift, matching the same
  // "structural UI copy is hardcoded here, not left to the LLM" convention
  // this file already uses for the company CTA's own button label
  // ("Get Started", above/below). Placed AFTER the conclusion and BEFORE
  // the existing company/contact CTA — never in the middle of the article,
  // never replacing or duplicating the existing CTA.
  const resourceCta = content?.resourceCta;
  const resourceCtaTsx =
    resourceCta && typeof resourceCta.url === 'string' && typeof resourceCta.title === 'string'
      ? `        <section className="pseo-resource-cta" aria-label="Related resource">
          <p>{"Want a deeper framework? Explore our "}<a href={${jsExpr(resourceCta.url)}} className="pseo-resource-cta-button">{${jsExpr(resourceCta.title)}}</a>{"."}</p>
        </section>`
      : '';

  const validPaths = buildValidPathSet(siteProfile);
  const cta = content?.cta || {};
  // A destination resolved at publish time (publishEntry.js
  // withContactDestination) is authoritative: the verified contact page, or
  // no link at all when none could be verified. Content published without
  // that step keeps the existing route-based resolution.
  const primaryActionPath =
    cta.destinationVerified === undefined ? resolveCtaPath(cta.primaryActionPath, validPaths) : cta.destinationVerified ? cta.primaryActionPath : null;
  const ctaLabel = 'Get Started';
  const ctaBodyTsx = cta.bodyHtml
    ? `          <div dangerouslySetInnerHTML={{ __html: ${jsExpr(cta.bodyHtml)} }} />\n`
    : '';
  const ctaDownloadTsx = cta.downloadOffer
    ? `          <p className="pseo-cta-download">{${jsExpr(cta.downloadOffer)}}</p>\n`
    : '';
  // Bordered/filled card (.pseo-cta in the scoped stylesheet above) instead
  // of an inline style object — background/border both use the same
  // detected-token-with-fallback pattern as everything else in that block.
  const ctaTsx = `        <section className="pseo-cta" aria-label="Call to action">
          <h2>{${jsExpr(cta.headline || 'Ready to get started?')}}</h2>
${ctaBodyTsx}${primaryActionPath ? `          <a href={${jsExpr(primaryActionPath)}} className="pseo-cta-button">{${jsExpr(ctaLabel)}}</a>\n` : ''}${ctaDownloadTsx}        </section>`;

  const scriptTags = [
    faqSchema ? `        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${jsExpr(safeJsonLd(faqSchema))} }} />` : null,
    `        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${jsExpr(safeJsonLd(articleSchema))} }} />`,
  ]
    .filter(Boolean)
    .join('\n');

  let mainTsx = `      <main className="pseo-content" style=${containerStyleTsx}>
${heroTsx}

${tocTsx}${tocTsx ? '\n\n' : ''}${sectionsTsx}${sectionsTsx ? '\n\n' : ''}${faqTsx}${faqTsx ? '\n\n' : ''}${conclusionTsx}${conclusionTsx ? '\n\n' : ''}${referencesTsx}${referencesTsx ? '\n\n' : ''}${resourceCtaTsx}${resourceCtaTsx ? '\n\n' : ''}${ctaTsx}
      </main>`;

  // Content preferences (TOC / CTA placement) — content.presentation is
  // resolved per publish (pageLayout.js); default keeps mainTsx above as-is.
  const presentation = content?.presentation || null;
  if (!isDefaultPresentation(presentation)) {
    const interactive = presentation.ctaMode === 'interactive';
    const sidebar = hasSidebar(presentation);
    const ctaForCards = { ...cta, primaryActionPath };
    const html = (value, className) => `        <div${className ? ` className="${className}"` : ''} dangerouslySetInnerHTML={{ __html: ${jsExpr(value)} }} />`;
    // One CTA only: floating replaces the end CTA (interactive questions stay
    // at the end without a second button). 'below-toc' adds a CTA card under the
    // sidebar TOC and keeps the end CTA (buildSidebarHtml).
    let endCtaTsx = ctaTsx;
    if (presentation.cta === 'floating') endCtaTsx = interactive ? html(buildCtaCardHtml(ctaForCards, { interactive, className: 'pseo-cta-interactive', includeBody: false, includeButton: false })) : '';
    else if (interactive) endCtaTsx = html(buildCtaCardHtml(ctaForCards, { interactive, className: 'pseo-cta-interactive', buttonLabel: ctaLabel }));
    const articleTsx = [sidebar ? '' : tocTsx, sectionsTsx, faqTsx, conclusionTsx, referencesTsx, resourceCtaTsx, endCtaTsx].filter(Boolean).join('\n\n');
    const asideHtml = sidebar ? buildSidebarHtml(presentation, buildTocNavHtml(tocEntries), ctaForCards) : '';
    const bodyTsx = sidebar
      ? `        <div className="pseo-layout-shell"><div className="pseo-layout pseo-layout--${presentation.toc === 'right' ? 'right' : 'left'}">
        <aside className="pseo-aside" dangerouslySetInnerHTML={{ __html: ${jsExpr(asideHtml)} }} />
        <div className="pseo-main">
${articleTsx}
        </div></div></div>`
      : articleTsx;
    const accent = siteProfile?.designProfile?.colors?.primary || '#27272a';
    const layoutCss = `${sidebar ? '.pseo-content:has(.pseo-layout){max-width:1200px !important}\n' : ''}${buildLayoutCss('.pseo-content', { accent })}`;
    // The floating CTA sits outside <main> (a sibling in the page fragment),
    // so no article wrapper can constrain its fixed positioning.
    const floatingTsx = presentation.cta === 'floating' ? `\n${html(buildFloatingCtaHtml(ctaForCards, ctaLabel, { side: presentation.toc === 'left' ? 'right' : 'left' }))}` : '';
    mainTsx = `      <main className="pseo-content" style=${containerStyleTsx}>
        <style dangerouslySetInnerHTML={{ __html: ${jsExpr(layoutCss)} }} />
${heroTsx}

${bodyTsx}
      </main>${floatingTsx}`;
  }

  // <Helmet> stays a sibling ahead of <Layout>, not nested inside it — since
  // HelmetProvider is already at the site's app root, Helmet works from
  // anywhere in the tree, so there's no reason to couple its placement to
  // whichever chrome-wrapping strategy (Layout vs. raw Navbar/Footer) this
  // particular site happens to use.
  const bodyTsx = usesLayout
    ? `      <Layout>\n${mainTsx}\n      </Layout>`
    : `${navbarImport ? '      <Navbar />\n' : ''}${mainTsx}\n${footerImport ? '      <Footer />' : ''}`;

  const tsxSource = `import { Helmet } from 'react-helmet-async';
${layoutImport ? `${layoutImport}\n` : ''}${navbarImport ? `${navbarImport}\n` : ''}${footerImport ? `${footerImport}\n` : ''}
// Generated by the PSEO page-generation pipeline (step 6 — CLAUDE.md §14).
// Deterministically assembled, no LLM involved in this file's own
// generation. Uses react-helmet-async for head tags (the meta approach
// detected for this site by step 1's readSiteProfile) — if a future site
// uses a different approach (custom SEO component, react-helmet,
// React 19 native tags), that branching is a later refinement. Chrome
// (header/footer) is handled per the site's own detected composition: a
// Layout wrapper if one was found, raw Navbar/Footer composition as a
// fallback, or neither at all if this site already renders Navbar/Footer
// once at the routing level (see readSite.js's chromeComposition).
export default function ${componentName}() {
  return (
    <>
      <Helmet>
        <title>{${jsExpr(content?.meta?.title || entry?.keyword || componentName)}}</title>
        <meta name="description" content={${jsExpr(content?.meta?.description || '')}} />
${scopedStyleTsx}
${scriptTags}
      </Helmet>
${bodyTsx}
    </>
  );
}
`;

  console.log(
    `${LOG} done — componentName=${componentName} routePath=${routePath} filePath=${filePath} sections=${sections.length} faq=${faqItems.length}`
  );

  return { tsxSource, routePath, componentName, filePath };
}
