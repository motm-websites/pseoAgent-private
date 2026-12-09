import { dedupeKeywords, keywordTokens, coreTokens, jaccard } from './bulkKeywords.js';
import { splitTypedKeywords } from './keywordSplit.js';

// The keyword box of "Create new pages" and Setup. Whatever the user types is
// ALWAYS used exactly as written (exact_keyword, exactKeyword.js), split on
// new lines, commas and semicolons (keywordSplit.js, the same rule as the
// box's live count). "Also let AI suggest more keywords" only ADDS AI
// keywords on top; it never replaces or rewrites the typed ones.
export const MAX_TYPED_KEYWORDS = 20;

export function parseTypedKeywords(text) {
  return splitTypedKeywords(text);
}

// -> { entries: [{ keyword, exact_keyword, flag? }], removed, warnings } or
// { error } (nothing usable, or more than `max`). Exact duplicates (ignoring
// case) and keywords that would get the same page address are removed;
// near-duplicates are kept with a flag (bulkKeywords.js dedupeKeywords()).
export function typedKeywordEntries(text, existing = [], { max = MAX_TYPED_KEYWORDS } = {}) {
  const keywords = parseTypedKeywords(text);
  if (!keywords.length) return { error: 'Type at least one keyword.' };
  const { kept, removed, warnings } = dedupeKeywords(keywords.map((keyword) => ({ keyword })), existing, { clean: false });
  if (!kept.length) return { error: 'Every keyword is already in this project.', removed };
  if (kept.length > max) return { error: `At most ${max} keywords here (you entered ${kept.length}). Use Automated pages for more.` };
  return {
    entries: kept.map((k) => ({ keyword: k.keyword, exact_keyword: k.keyword, topic: null, page_type: null, ...(k.flag ? { flag: k.flag } : {}) })),
    removed,
    warnings,
  };
}

// The keywords for one planned batch, for both routes.
//   text:      what the user typed (may be empty)
//   aiSuggest: "Also let AI suggest more keywords" ticked
//   aiPlan(typedKeywords | null, count): the route's AI planner -> entries;
//              typedKeywords is the typed list (a seed), null = discover from the site
//   aiCount:   how many AI keywords to ask for
// -> { path: 'typed' | 'typed+ai' | 'ai-discovery', typedCount, entries, removed, warnings, aiAdded, aiError? }
//    or { error } (bad typed input). Typed keywords always come first and are
// never changed; AI keywords that repeat a typed or existing keyword (exactly,
// by page address, or nearly) are dropped, and the batch stays within `max`.
export async function planBatchKeywords({ text, aiSuggest = false, existing = [], aiPlan, aiCount = 5, max = MAX_TYPED_KEYWORDS }) {
  const typedCount = parseTypedKeywords(text).length;
  if (!typedCount) {
    const entries = await aiPlan(null, aiCount);
    return { path: 'ai-discovery', typedCount: 0, entries, removed: [], warnings: [], aiAdded: entries.length };
  }
  const typed = typedKeywordEntries(text, existing, { max });
  if (typed.error) return { ...typed, typedCount };
  if (!aiSuggest) return { path: 'typed', typedCount, ...typed, aiAdded: 0 };

  const room = Math.min(aiCount, max - typed.entries.length);
  let suggestions = [];
  let aiError = null;
  if (room > 0) {
    try {
      suggestions = await aiPlan(typed.entries.map((e) => e.keyword), room);
    } catch (err) {
      // The typed keywords are saved either way.
      aiError = err.message;
    }
  }
  const taken = [...existing, ...typed.entries.map((e) => e.keyword)];
  const { kept } = dedupeKeywords(suggestions || [], taken);
  const extras = kept
    .filter((k) => !k.flag) // a near copy of a typed/existing keyword (or of another suggestion) adds nothing
    .filter((k) => !taken.some((t) => isRewordingOf(k.keyword, t)))
    .slice(0, Math.max(0, room))
    .map(({ flag, ...k }) => ({ ...k, exact_keyword: null }));
  return { path: 'typed+ai', typedCount, entries: [...typed.entries, ...extras], removed: typed.removed, warnings: typed.warnings, aiAdded: extras.length, ...(aiError ? { aiError } : {}) };
}

// An AI suggestion that only rewords a keyword we already have ("how to use
// trigger events for B2B outreach" for the typed "How to Use Trigger Events to
// Make B2B Outreach More Relevant"): all its main words are in it, or the two
// share most of their main words.
export function isRewordingOf(suggestion, keyword) {
  const a = coreTokens(keywordTokens(suggestion));
  const b = coreTokens(keywordTokens(keyword));
  if (!a.length || !b.length) return false;
  const bSet = new Set(b);
  return a.every((t) => bSet.has(t)) || jaccard(a, b) >= 0.6;
}

// Puts each typed keyword's flag back on its inserted row (the API response
// only; flags are not stored).
export function withFlags(rows, entries) {
  const flags = new Map(entries.filter((e) => e.flag).map((e) => [e.keyword, e.flag]));
  return (rows || []).map((r) => (flags.has(r.keyword) ? { ...r, flag: flags.get(r.keyword) } : r));
}
