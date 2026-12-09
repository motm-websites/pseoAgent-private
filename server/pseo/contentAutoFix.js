import * as cheerio from 'cheerio';
import { toTitleCase } from './staticPageRenderer.js';
import { exactKeywordOf, fixExactMetaTitle } from './exactKeyword.js';

// Deterministic fixes for the quality-gate failures that don't need a rewrite
// (no AI, no credits), applied before a page is failed:
//  - a figure that isn't in the company data or the verified stats ("₹50
//    million", "$18"): only the sentence(s) containing it are removed (a table
//    row containing it is removed);
//  - the meta title's length / missing primary keyword.
// publishEntry.js re-validates the fixed page and keeps the fix only if it
// is no worse.

const TITLE_MIN = 15;
const TITLE_MAX = 70;
const TITLE_TARGET = 60;

const norm = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}%₹$.]+/gu, ' ').replace(/\s+/g, ' ').trim();
const textOf = (html) => cheerio.load(`<div>${html}</div>`, null, false).root().text();

// Splits an element's inner HTML into sentences without breaking tags.
const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=(?:<[^>]+>)*["“'(\[]?[\p{Lu}\p{N}₹$])/u;

// Removes the sentences (and table rows) whose text contains any of `claims`.
// -> { html, removed: [sentence text] }
export function removeClaimSentences(html, claims) {
  const wanted = claims.map(norm).filter(Boolean);
  const has = (text) => wanted.some((c) => norm(text).includes(c));
  const $ = cheerio.load(`<div id="root">${html || ''}</div>`, null, false);
  const removed = [];

  $('tr').each((_, tr) => {
    if (has($(tr).text())) {
      removed.push($(tr).text().replace(/\s+/g, ' ').trim());
      $(tr).remove();
    }
  });
  $('table').each((_, t) => {
    if (!$(t).find('tr').filter((__, r) => $(r).find('td').length > 0).length) $(t).remove(); // only a header row left
  });

  $('p, li, blockquote, figcaption, dd, dt').each((_, el) => {
    if ($(el).find('p, li, blockquote, table').length || !has($(el).text())) return;
    const parts = ($(el).html() || '').split(SENTENCE_SPLIT);
    const keep = parts.filter((part) => {
      if (!has(textOf(part))) return true;
      removed.push(textOf(part).replace(/\s+/g, ' ').trim());
      return false;
    });
    if (keep.length && textOf(keep.join(' ')).trim()) $(el).html(keep.join(' '));
    else $(el).remove();
  });
  $('ul, ol').each((_, list) => {
    if (!$(list).children('li').length) $(list).remove();
  });
  return { html: $('#root').html() || '', removed };
}

// sections[3] "Heading" -> getter/setter for that field's HTML.
function fieldAccess(content, field) {
  let m = /^sections\[(\d+)\]/.exec(field);
  if (m && content.sections?.[m[1]]) {
    const s = content.sections[m[1]];
    return { get: () => s.bodyHtml, set: (h) => (s.bodyHtml = h) };
  }
  m = /^faq\[(\d+)\]/.exec(field);
  if (m && content.faq?.[m[1]]) {
    const f = content.faq[m[1]];
    return { get: () => f.answerHtml, set: (h) => (f.answerHtml = h) };
  }
  if (field === 'conclusion' && content.conclusion) return { get: () => content.conclusion.bodyHtml, set: (h) => (content.conclusion.bodyHtml = h) };
  if (field === 'answerFirst' && content.answerFirst) return { get: () => content.answerFirst, set: (h) => (content.answerFirst = h) };
  return null;
}

// A meta title of 15-70 characters that contains the primary keyword,
// built from the existing title (never new claims): keyword first if missing,
// trimmed at a word boundary, the company name added only if too short.
export function fixMetaTitle({ title, keyword, companyName }) {
  const kw = toTitleCase(keyword || '') || '';
  const hasKw = (t) => !kw || norm(t).includes(norm(keyword));
  // At a natural break (": ", " | ", " – ", ", ") if there is one, else a word boundary.
  const trim = (t, max) => {
    if (t.length <= max) return t;
    const cut = t.slice(0, max + 1);
    const breakAt = Math.max(...[': ', ' | ', ' – ', ' — ', ' - ', ', '].map((sep) => cut.lastIndexOf(sep)));
    const end = breakAt >= max * 0.5 ? breakAt : Math.max(cut.lastIndexOf(' '), Math.floor(max * 0.6));
    return cut.slice(0, end).replace(/[\s:|,;–—-]+$/, '');
  };
  let t = String(title || '').trim() || kw;
  if (kw && norm(kw).includes(norm(t))) t = kw; // the old title adds nothing to the keyword
  if (!hasKw(t)) t = `${kw}: ${t}`;
  if (t.length > TITLE_MAX) {
    t = trim(t, TITLE_TARGET);
    if (!hasKw(t)) t = trim(kw, TITLE_MAX);
  }
  if (t.length < TITLE_MIN && companyName && `${t} | ${companyName}`.length <= TITLE_MAX) t = `${t} | ${companyName}`;
  return t;
}

// fixMetaTitle() for an exact keyword: the keyword is never changed or cut;
// a long suffix is shortened, and a very short title may get the company name.
export function fixExactTitle({ title, exact, companyName }) {
  let t = fixExactMetaTitle({ title, exact, max: TITLE_TARGET });
  if (t.length < TITLE_MIN && companyName && `${t} | ${companyName}`.length <= TITLE_MAX) t = `${t} | ${companyName}`;
  return t;
}

const TITLE_ISSUE = /meta title (is missing|length)|primary keyword does not appear in the meta title/;

// -> { content (a fixed copy), changes: [human-readable] }. Unchanged content
// when there's nothing this can fix.
export function autoFixContent({ content, validation, blueprint, entry, companyName }) {
  const fixed = structuredClone(content);
  const changes = [];

  const byField = new Map();
  for (const c of validation?.factual?.unsupportedClaims || []) {
    if (c.type !== 'numeric') continue;
    byField.set(c.field, [...(byField.get(c.field) || []), c.claim]);
  }
  for (const [field, claims] of byField) {
    const access = fieldAccess(fixed, field);
    if (!access) continue;
    const { html, removed } = removeClaimSentences(access.get(), claims);
    if (!removed.length) continue;
    access.set(html);
    changes.push(`removed ${removed.length} sentence(s) with unsupported ${claims.map((c) => `"${c}"`).join(', ')} from ${field}`);
  }

  if ((validation?.seo?.issues || []).some((i) => TITLE_ISSUE.test(i))) {
    const before = fixed.meta?.title || '';
    const exact = exactKeywordOf(entry);
    // A typed keyword stays exactly as typed: only the suffix after it is shortened.
    const after = exact ? fixExactTitle({ title: before, exact, companyName }) : fixMetaTitle({ title: before, keyword: blueprint?.primaryKeyword || entry?.keyword, companyName });
    if (after && after !== before) {
      fixed.meta = { ...(fixed.meta || {}), title: after };
      changes.push(`meta title "${before}" -> "${after}"`);
    }
  }
  return { content: changes.length ? fixed : content, changes };
}
