import { dedupeKeywords } from './bulkKeywords.js';

// The keyword box of "Create new pages" and Setup. Whatever the user types is
// used exactly as written (exact_keyword, exactKeyword.js): one keyword per
// line, trimmed only. AI keyword discovery runs only when the box is empty or
// "Let AI suggest keywords" is ticked (the routes decide that).
export const MAX_TYPED_KEYWORDS = 20;

export function parseTypedKeywords(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

// -> { entries: [{ keyword, exact_keyword, flag? }], removed, warnings } or
// { error } (nothing usable, or more than `max`). Exact duplicates (ignoring
// case) and keywords that would get the same page address are removed;
// near-duplicates are kept with a flag (bulkKeywords.js dedupeKeywords()).
export function typedKeywordEntries(text, existing = [], { max = MAX_TYPED_KEYWORDS } = {}) {
  const lines = parseTypedKeywords(text);
  if (!lines.length) return { error: 'Type at least one keyword.' };
  const { kept, removed, warnings } = dedupeKeywords(lines.map((keyword) => ({ keyword })), existing, { clean: false });
  if (!kept.length) return { error: 'Every keyword is already in this project.', removed };
  if (kept.length > max) return { error: `At most ${max} keywords here (you entered ${kept.length}). Use Automated pages for more.` };
  return {
    entries: kept.map((k) => ({ keyword: k.keyword, exact_keyword: k.keyword, topic: null, page_type: null, ...(k.flag ? { flag: k.flag } : {}) })),
    removed,
    warnings,
  };
}

// Puts each typed keyword's flag back on its inserted row (the API response
// only; flags are not stored).
export function withFlags(rows, entries) {
  const flags = new Map(entries.filter((e) => e.flag).map((e) => [e.keyword, e.flag]));
  return (rows || []).map((r) => (flags.has(r.keyword) ? { ...r, flag: flags.get(r.keyword) } : r));
}
