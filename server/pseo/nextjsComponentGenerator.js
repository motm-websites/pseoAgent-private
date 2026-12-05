// Renders a PSEO entry's saved content into a native Next.js page file.
// Pure and deterministic (no Claude call, no I/O) — same "must always
// compile" contract as renderPage.js: every dynamic value is embedded via
// JSON.stringify, never raw template interpolation, so quotes/backticks/`${`
// inside generated content can never break the file.
//
// Chrome (header/footer) comes for free: App Router wraps every page in the
// repo's own root app/layout.tsx, and Pages Router in its own _app — so the
// generated page never imports the site's components itself.

import { sanitizeReferences, referenceLabel, isReferencesHeading, REFERENCES_HEADING } from './sourceClassifier.js';
import { renderRelatedPagesHtml } from './relatedPages.js';
import { placeImagesInSections } from './imagePlacement.js';
import { applyStatCitations, stripStatRefs, renderDataSourcesHtml } from './statCitations.js';
import { isDefaultPresentation, hasSidebar, buildTocNavHtml, buildSidebarHtml, buildCtaCardHtml, buildFloatingCtaHtml, buildLayoutCss } from './pageLayout.js';
import { toTitleCase } from './staticPageRenderer.js';

const ROUTE_PREFIX = 'pseo';

export function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'page';
}

export function slugToComponentName(slug) {
  const pascal = slug
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
  return /^[0-9]/.test(pascal) ? `Page${pascal}Page` : `${pascal}Page`;
}

// Next.js resolves app/ and src/app/ (or pages/ and src/pages/) — src/ is
// only used when the root-level directory doesn't exist. App Router wins
// when both exist, matching Next.js's own precedence for a given route.
// Returns null when this isn't recognizably a Next.js repo layout.
export function detectNextjsLayout(paths) {
  const list = paths || [];
  const hasDir = (dir) => list.some((p) => p.startsWith(`${dir}/`));
  const has = (re) => list.some((p) => re.test(p));
  const typescript = list.some((p) => /(^|\/)tsconfig\.json$/.test(p));

  const appDir = ['app', 'src/app'].find((d) => has(new RegExp(`^${d.replace('/', '\\/')}/(layout|page)\\.(tsx|ts|jsx|js)$`)));
  if (appDir) return { routerType: 'app', baseDir: appDir, typescript };

  const pagesDir = ['pages', 'src/pages'].find(hasDir);
  if (pagesDir) return { routerType: 'pages', baseDir: pagesDir, typescript };

  return null;
}

export function getNextjsPagePaths(layout, slug) {
  const ext = layout.typescript ? 'tsx' : 'jsx';
  const filePath =
    layout.routerType === 'app'
      ? `${layout.baseDir}/${ROUTE_PREFIX}/${slug}/page.${ext}`
      : `${layout.baseDir}/${ROUTE_PREFIX}/${slug}.${ext}`;
  return { filePath, routePath: `/${ROUTE_PREFIX}/${slug}` };
}

function stripStatMarkers(html) {
  return String(html || '').replace(/\s*\[STAT:[^\]]*\]/gi, '');
}

const j = (v) => JSON.stringify(v ?? '');

function html(tag, value, className) {
  const cls = className ? ` className=${j(className)}` : '';
  return `<${tag}${cls} dangerouslySetInnerHTML={{ __html: ${j(stripStatMarkers(value))} }} />`;
}

function isFaqHeading(heading) {
  return /frequently asked questions|^faqs?$/i.test(String(heading || '').trim());
}

// Same rules and spacing as renderPage.js's buildScopedStyleBlock(), fed from
// resolveNextjsDesign(). Every rule is scoped to .pseo-page so it outranks a
// Tailwind preflight reset (which strips list markers, table borders and
// heading sizes) without touching the rest of the site. Fallbacks are neutral
// translucent greys so an untokenised site still shows borders and cards on
// either a light or dark background.
export function buildPageCss(design = {}) {
  const accent = design.accentColor || '#27272a';
  const accentFg = design.accentForegroundColor || '#ffffff';
  const text = design.textColor || 'inherit';
  const muted = design.mutedTextColor || 'inherit';
  const card = design.cardColor || 'rgba(127,127,127,0.06)';
  const border = design.borderColor || 'rgba(127,127,127,0.25)';
  const hint = design.radiusHint;
  const hintRadius = hint === 'sharp' ? '4px' : hint === 'rounded' ? '0.75rem' : null;
  const cardRadius = design.radius || hintRadius || '0.75rem';
  const ctaRadius = design.radius || hintRadius || '1.5rem';
  const buttonRadius = hintRadius || '9999px';
  const bodyFont = design.bodyFontFamily ? `font-family:${design.bodyFontFamily};` : '';
  const headingFont = design.headingFontFamily ? `font-family:${design.headingFontFamily};` : '';
  const background = design.backgroundColor ? `background-color:${design.backgroundColor};` : '';
  const pageColor = design.textColor ? `color:${design.textColor};` : '';

  return `
.pseo-page{max-width:72ch;margin:0 auto;padding:7rem 1rem 2rem;line-height:1.6;font-size:1.125rem;${bodyFont}${pageColor}${background}}
.pseo-page h1,.pseo-page h2,.pseo-page h3,.pseo-page h4{${headingFont}color:${text}}
.pseo-page h1{font-size:clamp(2rem,4.5vw,3rem);font-weight:700;line-height:1.15;margin:0 0 1rem}
.pseo-page h2{font-size:clamp(1.4rem,3vw,1.75rem);font-weight:700;line-height:1.25;margin:3rem 0 1.25rem;padding-bottom:.6rem;border-bottom:1px solid ${border}}
.pseo-page h3{font-size:clamp(1.1rem,2vw,1.3rem);font-weight:600;line-height:1.35;margin:2.25rem 0 .75rem}
.pseo-page h4{font-size:1.05rem;font-weight:600;line-height:1.4;margin:1.75rem 0 .5rem}
.pseo-page p{margin:0 0 1.25rem;color:${text}}
.pseo-page ul,.pseo-page ol{margin:0 0 1.25rem;padding-left:1.5rem}
.pseo-page ul{list-style:disc}
.pseo-page ol{list-style:decimal}
.pseo-page ul ul{list-style:circle}
.pseo-page li{margin-bottom:.5rem;color:${text}}
.pseo-page li::marker{color:${accent}}
.pseo-page a{color:${accent};text-decoration:underline;text-underline-offset:2px}
.pseo-page a:hover{opacity:.85}
.pseo-page strong{font-weight:700}
.pseo-page dl{margin:0 0 1.25rem}
.pseo-page dt{font-weight:600;margin-top:1rem;color:${text}}
.pseo-page dd{margin:.25rem 0 0;color:${muted}}
.pseo-page table{width:100%;border-collapse:collapse;margin:1.75rem 0;font-size:.95rem}
.pseo-page th,.pseo-page td{border:1px solid ${border};padding:.65rem .9rem;text-align:left;vertical-align:top}
.pseo-page thead th,.pseo-page tr:first-child th{background:${card};font-weight:700}
@media (max-width:640px){.pseo-page table{display:block;overflow-x:auto}}
.pseo-page .pseo-hero{margin-bottom:2.5rem}
.pseo-page .pseo-back-link{display:inline-flex;align-items:center;gap:.4rem;margin-bottom:1.5rem;font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:${accent};text-decoration:none}
.pseo-page .pseo-back-link:hover{opacity:.8}
.pseo-page .pseo-hero-meta{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem;margin-bottom:1.25rem}
.pseo-page .pseo-category-pill{font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.08em;padding:.3rem .9rem;border-radius:9999px;background-color:${card};border:1px solid ${border};color:${accent}}
.pseo-page .pseo-hero-metaitem{font-size:.75rem;font-weight:500;text-transform:uppercase;letter-spacing:.05em;color:${muted}}
.pseo-page .pseo-toc{margin:0 0 2.5rem;padding:1.25rem 1.5rem;border:1px solid ${border};border-radius:${cardRadius};background-color:${card}}
.pseo-page .pseo-toc-title{margin:0 0 .75rem;font-size:.8125rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:${muted}}
.pseo-page .pseo-toc ul{margin:0;padding-left:1.25rem}
.pseo-page .pseo-toc li{margin-bottom:.4rem}
.pseo-page .pseo-toc a{text-decoration:none}
.pseo-page .pseo-toc a:hover{text-decoration:underline}
.pseo-page .pseo-faq{margin-bottom:1rem}
.pseo-page .pseo-faq-item{border:1px solid ${border};border-radius:${cardRadius};background-color:${card};margin-bottom:1rem;overflow:hidden;transition:border-color .15s ease}
.pseo-page .pseo-faq-item:hover{border-color:${accent}}
.pseo-page .pseo-faq-item summary{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:1.1rem 1.25rem;font-size:1.0625rem;font-weight:600;color:${text};cursor:pointer;list-style:none}
.pseo-page .pseo-faq-item summary::-webkit-details-marker{display:none}
.pseo-page .pseo-faq-item summary::after{content:"+";flex-shrink:0;font-size:1.25rem;font-weight:400;line-height:1;color:${accent}}
.pseo-page .pseo-faq-item[open] summary::after{content:"\\2212"}
.pseo-page .pseo-faq-answer{padding:0 1.25rem 1.25rem;color:${muted}}
.pseo-page .pseo-faq-answer p:last-child{margin-bottom:0}
.pseo-page .pseo-references{margin-top:2.5rem}
.pseo-page .pseo-ref-list{list-style:none;padding:0;margin:0}
.pseo-page .pseo-ref-list li{margin:0 0 .5rem;line-height:1.5}
.pseo-page .pseo-ref-type{color:${muted};opacity:.75;font-size:.85em}
.pseo-page .pseo-resource-cta{margin-top:2.5rem;padding-top:1.5rem;border-top:1px solid ${border}}
.pseo-page .pseo-resource-cta p{margin:0;font-size:1rem;color:${muted};line-height:1.7}
.pseo-page .pseo-resource-cta-button{display:inline-block;padding:.3rem .85rem;margin:0 .15rem;border-radius:${buttonRadius};border:1.5px solid ${accent};font-weight:600;font-size:.9em;line-height:1.5;text-decoration:none;color:${accent};transition:background-color .2s ease,color .2s ease}
.pseo-page .pseo-resource-cta-button:hover{background-color:${accent};color:${accentFg};opacity:1}
.pseo-page .pseo-cta{margin-top:3rem;padding:2.75rem 2rem;text-align:center;border:1px solid ${border};border-radius:${ctaRadius};background-color:${card}}
.pseo-page .pseo-cta h2{margin-top:0;padding-bottom:0;border-bottom:none}
.pseo-page .pseo-cta-download{color:${muted};font-size:.9375rem;margin-top:.75rem;margin-bottom:0}
.pseo-page .pseo-cta-button{display:inline-block;margin-top:1rem;padding:.9rem 2.25rem;border-radius:${buttonRadius};font-weight:700;font-size:.9375rem;text-decoration:none;background-color:${accent};color:${accentFg};transition:transform .2s ease,opacity .2s ease}
.pseo-page .pseo-cta-button:hover{transform:scale(1.03);opacity:.95}
`.trim();
}

function buildJsonLd({ content, companyName }) {
  const meta = content?.meta || {};
  const blocks = [];
  const article = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: meta.title || '',
    description: meta.description || '',
    datePublished: new Date().toISOString(),
  };
  if (companyName) {
    article.author = { '@type': 'Organization', name: companyName };
    article.publisher = { '@type': 'Organization', name: companyName };
  }
  blocks.push(article);
  const faq = (content?.faq || []).filter((f) => f?.question && f?.answerHtml);
  if (faq.length) {
    blocks.push({
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: faq.map((f) => ({
        '@type': 'Question',
        name: f.question,
        acceptedAnswer: { '@type': 'Answer', text: stripStatRefs(stripStatMarkers(f.answerHtml)).replace(/<[^>]+>/g, '').trim() },
      })),
    });
  }
  // `<` escaped so a literal closing script tag in content can't end the block early.
  return blocks.map((b) => JSON.stringify(b).replace(/</g, '\\u003c'));
}

const HEADING_LEVELS = ['h2', 'h3', 'h4'];

function humanizeWords(str) {
  return String(str || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function isSafeHref(href) {
  return typeof href === 'string' && /^(https?:\/\/|\/(?!\/))/i.test(href.trim());
}

// Same structure and order as renderPage.js: header (back link, category /
// read time / date, H1) → "On this page" → sections → FAQ → conclusion →
// References → resource CTA → CTA. No lead paragraph (removed per client
// direction in every renderer).
function buildBody({ content, entry, siteProfile }) {
  const meta = content?.meta || {};
  const title = toTitleCase(entry?.keyword) || meta.title || '';
  const sections = placeImagesInSections(content?.sections || [], content?.images).filter((s) => !isFaqHeading(s?.heading) && !isReferencesHeading(s?.heading));
  const references = sanitizeReferences(content?.references);
  const faq = (content?.faq || []).filter((f) => f?.question && f?.answerHtml);
  const cta = content?.cta || {};

  const usedIds = new Set();
  const headingId = (text) => {
    const base = slugify(text).slice(0, 60) || 'section';
    let id = base;
    for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
    usedIds.add(id);
    return id;
  };

  const lines = [];

  // Header block
  const listingRoute = siteProfile?.blogStructure?.listingRoute;
  lines.push(`<header className="pseo-hero">`);
  if (isSafeHref(listingRoute)) {
    lines.push(`  <a href={${j(listingRoute)}} className="pseo-back-link">{${j(`← All ${humanizeWords(listingRoute.replace(/^\//, ''))}`)}}</a>`);
  }
  const readTime = `${Math.max(1, Math.round((content?.wordCountEstimate || 0) / 200))} min read`;
  const date = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  lines.push(`  <div className="pseo-hero-meta">`);
  lines.push(`    <span className="pseo-category-pill">{${j(humanizeWords(entry?.page_type) || 'Insights')}}</span>`);
  lines.push(`    <span className="pseo-hero-metaitem">{${j(readTime)}}</span>`);
  lines.push(`    <span className="pseo-hero-metaitem">{${j(date)}}</span>`);
  lines.push(`  </div>`);
  lines.push(`  <h1>{${j(title)}}</h1>`);
  lines.push(`</header>`);

  // Sections (ids assigned first so the contents list can link to them)
  const sectionLines = [];
  const tocEntries = [];
  for (const s of sections) {
    const level = HEADING_LEVELS.includes(s.level) ? s.level : 'h2';
    sectionLines.push(`<section className="pseo-section">`);
    if (s.heading) {
      const id = headingId(s.heading);
      if (level === 'h2') tocEntries.push({ id, text: s.heading });
      sectionLines.push(`  <${level} id={${j(id)}}>{${j(s.heading)}}</${level}>`);
    }
    sectionLines.push(`  ${html('div', s.bodyHtml)}`);
    sectionLines.push(`</section>`);
  }

  // "On this page" — only useful with more than one top-level section.
  const headerEnd = lines.length;
  if (tocEntries.length > 1) {
    lines.push(`<nav className="pseo-toc" aria-label="On this page">`);
    lines.push(`  <p className="pseo-toc-title">{"On this page"}</p>`);
    lines.push(`  <ul>`);
    for (const e of tocEntries) lines.push(`    <li><a href={${j(`#${e.id}`)}}>{${j(e.text)}}</a></li>`);
    lines.push(`  </ul>`);
    lines.push(`</nav>`);
  }
  const tocEnd = lines.length;
  lines.push(...sectionLines);

  if (faq.length) {
    lines.push(`<section className="pseo-faq" aria-label="Frequently Asked Questions">`);
    lines.push(`  <h2>{"Frequently Asked Questions"}</h2>`);
    for (const f of faq) {
      lines.push(`  <details className="pseo-faq-item">`);
      lines.push(`    <summary>{${j(f.question)}}</summary>`);
      lines.push(`    ${html('div', f.answerHtml, 'pseo-faq-answer')}`);
      lines.push(`  </details>`);
    }
    lines.push(`</section>`);
  }

  if (content?.conclusion?.bodyHtml) {
    lines.push(`<section className="pseo-section" aria-label="Conclusion">`);
    lines.push(`  <h2>{"Conclusion"}</h2>`);
    lines.push(`  ${html('div', content.conclusion.bodyHtml)}`);
    lines.push(`</section>`);
  }

  if (references.length) {
    lines.push(`<section className="pseo-references">`);
    lines.push(`  <h2>{${j(REFERENCES_HEADING)}}</h2>`);
    lines.push(`  <ul className="pseo-ref-list">`);
    for (const r of references) {
      lines.push(
        `    <li><a href={${j(r.url)}} target="_blank" rel="noopener noreferrer nofollow">{${j(r.title)}}</a>{" "}<span className="pseo-ref-type">{${j(`(${referenceLabel(r.type)})`)}}</span></li>`
      );
    }
    lines.push(`  </ul>`);
    lines.push(`</section>`);
  }

  // "Data sources" for verified stats (statCitations.js), right after references.
  const dataSourcesHtml = renderDataSourcesHtml(content?.stats);
  if (dataSourcesHtml) lines.push(`<div dangerouslySetInnerHTML={{ __html: ${j(dataSourcesHtml)} }} />`);
  const relatedPagesHtml = renderRelatedPagesHtml(content?.relatedPages);
  if (relatedPagesHtml) lines.push(`<div dangerouslySetInnerHTML={{ __html: ${j(relatedPagesHtml)} }} />`);

  // Resource CTA — fixed sentence, same as the React/static renderers.
  const resourceCta = content?.resourceCta;
  if (resourceCta && typeof resourceCta.title === 'string' && resourceCta.title.trim() && isSafeHref(resourceCta.url)) {
    lines.push(`<section className="pseo-resource-cta" aria-label="Related resource">`);
    lines.push(
      `  <p>{"Want a deeper framework? Explore our "}<a href={${j(resourceCta.url.trim())}} className="pseo-resource-cta-button">{${j(resourceCta.title.trim())}}</a>{"."}</p>`
    );
    lines.push(`</section>`);
  }

  // CTA — content.cta is { headline, bodyHtml, primaryActionPath, downloadOffer }.
  // A destination resolved at publish time (publishEntry.js
  // withContactDestination) is authoritative: the verified contact page, or
  // no link at all when none could be verified. Content published without
  // that step keeps the existing fallback.
  const ctaPath = typeof cta.primaryActionPath === 'string' ? cta.primaryActionPath.trim() : '';
  const href =
    cta.destinationVerified === undefined
      ? ctaPath.startsWith('/') && !ctaPath.startsWith('//') && ctaPath !== '/' ? ctaPath : '/contact'
      : cta.destinationVerified ? ctaPath : null;
  const ctaStart = lines.length;
  lines.push(`<section className="pseo-cta" aria-label="Call to action">`);
  lines.push(`  <h2>{${j(cta.headline || 'Ready to get started?')}}</h2>`);
  if (cta.bodyHtml) lines.push(`  ${html('div', cta.bodyHtml)}`);
  if (href) lines.push(`  <a className="pseo-cta-button" href={${j(href)}}>{"Get Started"}</a>`);
  if (cta.downloadOffer) lines.push(`  <p className="pseo-cta-download">{${j(cta.downloadOffer)}}</p>`);
  lines.push(`</section>`);

  // Content preferences (TOC / CTA placement) — content.presentation is
  // resolved per publish (pageLayout.js); default returns the lines above.
  const presentation = content?.presentation || null;
  if (!isDefaultPresentation(presentation)) {
    const interactive = presentation.ctaMode === 'interactive';
    const sidebar = hasSidebar(presentation);
    const ctaForCards = { ...cta, primaryActionPath: href };
    const raw = (value, className) => `<div${className ? ` className="${className}"` : ''} dangerouslySetInnerHTML={{ __html: ${j(value)} }} />`;
    const header = lines.slice(0, headerEnd);
    const tocLines = sidebar ? [] : lines.slice(headerEnd, tocEnd);
    const middle = lines.slice(tocEnd, ctaStart);
    // One CTA only: floating replaces the end CTA (interactive questions stay
    // at the end without a second button). 'below-toc' adds a CTA card under the
    // sidebar TOC and keeps the end CTA (buildSidebarHtml).
    let ctaLines = lines.slice(ctaStart);
    if (presentation.cta === 'floating') ctaLines = interactive ? [raw(buildCtaCardHtml(ctaForCards, { interactive, className: 'pseo-cta-interactive', includeBody: false, includeButton: false }))] : [];
    else if (interactive) ctaLines = [raw(buildCtaCardHtml(ctaForCards, { interactive, className: 'pseo-cta-interactive', buttonLabel: 'Get Started' }))];
    const article = [...tocLines, ...middle, ...ctaLines];
    const accent = resolveNextjsDesign(siteProfile)?.accentColor || '#27272a';
    const css = `${sidebar ? '.pseo-page:has(.pseo-layout){max-width:1200px !important}\n' : ''}${buildLayoutCss('.pseo-page', { accent })}`;
    const out = [`<style dangerouslySetInnerHTML={{ __html: ${j(css)} }} />`, ...header];
    if (sidebar) {
      const asideHtml = buildSidebarHtml(presentation, buildTocNavHtml(tocEntries), ctaForCards);
      out.push(`<div className="pseo-layout-shell"><div className="pseo-layout pseo-layout--${presentation.toc === 'right' ? 'right' : 'left'}">`);
      out.push(`<aside className="pseo-aside" dangerouslySetInnerHTML={{ __html: ${j(asideHtml)} }} />`);
      out.push(`<div className="pseo-main">`, ...article, `</div></div></div>`);
    } else {
      out.push(...article);
    }
    // The floating CTA goes after </main> (see generateNextjsPage) so no
    // article wrapper can constrain its fixed positioning.
    const afterMain = presentation.cta === 'floating' ? raw(buildFloatingCtaHtml(ctaForCards, 'Get Started', { side: presentation.toc === 'left' ? 'right' : 'left' })) : '';
    return { body: out.map((l) => `      ${l}`).join('\n'), afterMain };
  }

  return { body: lines.map((l) => `      ${l}`).join('\n'), afterMain: '' };
}

// A CSS value is only carried through if it can't break out of a declaration.
function safeCssValue(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > 200 || /[;{}<>\\]|\/\*|expression\(|url\(/i.test(v)) return null;
  return v;
}

// The site's existing design data, selected (not re-extracted) from the same
// two sources the other renderers already use: siteProfile.designProfile
// (repo theme tokens — renderPage.js) and siteProfile.externalChrome (live
// site snapshot — staticPageRenderer.js). Repo tokens win per field when both
// exist. Every field is null when nothing real was captured.
export function resolveNextjsDesign(siteProfile) {
  const profile = siteProfile?.designProfile || {};
  const chrome = siteProfile?.externalChrome || {};
  const tokens = chrome.designTokens || {};
  const pick = (...values) => {
    for (const v of values) {
      const safe = safeCssValue(v);
      if (safe) return safe;
    }
    return null;
  };
  const hint = ['sharp', 'rounded', 'pill'].includes(tokens.borderRadiusHint) ? tokens.borderRadiusHint : null;
  return {
    accentColor: pick(profile.colors?.primary, chrome.accentColor),
    accentForegroundColor: pick(profile.colors?.primaryForeground),
    textColor: pick(profile.colors?.foreground, tokens.bodyTextColor),
    mutedTextColor: pick(profile.colors?.mutedForeground),
    backgroundColor: pick(profile.colors?.background, tokens.backgroundColor),
    cardColor: pick(profile.colors?.card),
    borderColor: pick(profile.colors?.border),
    bodyFontFamily: pick(profile.font?.family, tokens.bodyFontFamily),
    headingFontFamily: pick(tokens.headingFontFamily, profile.font?.family, tokens.bodyFontFamily),
    radius: pick(profile.radius?.lg, profile.radius?.base, profile.radius?.md),
    radiusHint: hint,
  };
}

// Returns { componentName, filePath, routePath, code, design }.
export function generateNextjsPage({ layout, slug, content, entry, companyName, canonicalUrl, siteProfile }) {
  content = applyStatCitations(content); // [Sn] -> source links; no-op without content.stats
  const design = resolveNextjsDesign(siteProfile);
  const componentName = slugToComponentName(slug);
  const { filePath, routePath } = getNextjsPagePaths(layout, slug);
  const meta = content?.meta || {};
  const title = meta.title || entry?.keyword || '';
  const description = meta.description || '';
  const jsonLd = buildJsonLd({ content, companyName });
  const scripts = jsonLd
    .map((ld) => `      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${j(ld)} }} />`)
    .join('\n');
  const style = `      <style dangerouslySetInnerHTML={{ __html: ${j(buildPageCss(design))} }} />`;
  const { body, afterMain } = buildBody({ content, entry, siteProfile });

  let code;
  if (layout.routerType === 'app') {
    const metadata = { title, description, ...(canonicalUrl ? { alternates: { canonical: canonicalUrl } } : {}) };
    code = `// Generated by PSEO Agent — edits will be overwritten on re-publish.
export const metadata = ${JSON.stringify(metadata, null, 2)};

export default function ${componentName}() {
  return (${afterMain ? `
    <>` : ''}
    <main className="pseo-page">
${style}
${scripts}
${body}
    </main>${afterMain ? `
    ${afterMain}
    </>` : ''}
  );
}
`;
  } else {
    code = `// Generated by PSEO Agent — edits will be overwritten on re-publish.
import Head from 'next/head';

export default function ${componentName}() {
  return (
    <>
      <Head>
        <title>{${j(title)}}</title>
        <meta name="description" content={${j(description)}} />
${canonicalUrl ? `        <link rel="canonical" href={${j(canonicalUrl)}} />\n` : ''}      </Head>
      <main className="pseo-page">
${style}
${scripts}
${body}
      </main>${afterMain ? `
      ${afterMain}` : ''}
    </>
  );
}
`;
  }

  return { componentName, filePath, routePath, code, design };
}
