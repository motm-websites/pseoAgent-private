// "Exact keyword": a keyword the user typed, pasted or uploaded is used as-is.
// It is stored twice on the page row: `keyword` (what everything already
// reads) and `exact_keyword` (the marker that it must not be changed). When
// exact_keyword is set:
//   - H1 / WordPress post title = the exact text (pageH1(), staticPageRenderer.js);
//     only an all-lowercase keyword gets its first letter capitalised
//   - the blueprint's primaryKeyword (and so the Rank Math focus keyword) = exact
//   - the meta title STARTS with the exact keyword; the AI may only add a short
//     suffix, and fixExactMetaTitle() shortens only that suffix
//   - the slug is slugifyForFile(exact) (staticPageRenderer.js)
// AI-discovered keywords (no exact_keyword) keep the existing behaviour.

export const META_TITLE_MAX = 60;

export function exactKeywordOf(entry) {
  const k = typeof entry?.exact_keyword === 'string' ? entry.exact_keyword.trim() : '';
  return k || null;
}

// "lead generation for steel suppliers" -> "Lead generation for steel suppliers";
// anything with a capital already ("iPhone repair", "SaaS lead gen") or no
// case at all (Hindi) is left exactly as typed.
export function displayExactKeyword(exact) {
  const s = String(exact || '');
  const allLower = s === s.toLowerCase() && s !== s.toUpperCase();
  return allLower ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// The meta title for an exact keyword: the keyword itself, then at most a
// short suffix the AI added (": a buyer's guide", " | Acme"). A title that
// doesn't start with the keyword is replaced by it; a title that is too long
// loses (part of) its suffix, never any of the keyword.
export function fixExactMetaTitle({ title, exact, max = META_TITLE_MAX }) {
  const keyword = displayExactKeyword(exact);
  const t = String(title || '').trim();
  const startsWithKeyword = t.toLowerCase().startsWith(keyword.toLowerCase());
  if (!startsWithKeyword) return keyword;
  // Keep the keyword exactly as typed (only the first letter may be raised).
  let suffix = t.slice(keyword.length);
  if (keyword.length + suffix.length <= max) return keyword + suffix;
  const room = max - keyword.length;
  if (room <= 3) return keyword;
  // Cut the suffix at a word boundary; drop trailing separators.
  suffix = suffix.slice(0, room + 1);
  const lastSpace = suffix.lastIndexOf(' ');
  suffix = (lastSpace > 0 ? suffix.slice(0, lastSpace) : suffix.slice(0, room)).replace(/[\s:|,;–—-]+$/, '');
  return /\w/.test(suffix) ? keyword + suffix : keyword;
}

// Applied to every blueprint planPage() returns for an entry with an exact
// keyword: the AI never gets to change it.
export function applyExactKeyword(blueprint, entry) {
  const exact = exactKeywordOf(entry);
  if (!exact || !blueprint) return blueprint;
  return { ...blueprint, primaryKeyword: exact, metaTitle: fixExactMetaTitle({ title: blueprint.metaTitle, exact }) };
}

// The planner prompt's block for an exact keyword.
export function exactKeywordPromptBlock(entry) {
  const exact = exactKeywordOf(entry);
  if (!exact) return '';
  return `
EXACT KEYWORD (set by the user, never change it): "${exact}"
- "primaryKeyword" must be exactly "${exact}" (same words, same spelling, same capitalisation).
- "metaTitle" must START with exactly "${exact}". Do not rephrase it, do not turn it into a question, do not reorder or translate it. You may append ONE short suffix after it (for example ": A Buyer's Guide", or " | " followed by the company name), keeping the whole title within ${META_TITLE_MAX} characters, or use the keyword alone.
- Plan the page around this keyword's real search intent; headings (H2/H3) may be questions.
`;
}
