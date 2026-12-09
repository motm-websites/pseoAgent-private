// How the keyword box of "Create new pages" and Setup splits what the user
// types: on new lines, commas and semicolons; each keyword trimmed, blanks
// skipped. Keyword FILES (.txt/.docx) do not use this: one keyword per line.
//
// Kept byte-identical in server/pseo/keywordSplit.js (server) and
// src/lib/keywordSplit.js (the box's live count), so what the user sees is
// what gets saved; a test fails if the two copies ever differ.
// No imports: the server and the browser both load this file as-is.
export function splitTypedKeywords(text) {
  return String(text || '')
    .split(/[\r\n,;]+/)
    .map((keyword) => keyword.trim())
    .filter(Boolean);
}
