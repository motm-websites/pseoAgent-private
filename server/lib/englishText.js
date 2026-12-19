// English-only helpers for stats and written page text.

// True when the text has any letter outside the Latin script (Devanagari,
// Tamil, Bengali, Arabic, CJK, ...). Accented Latin letters (é, ü), digits,
// punctuation and symbols such as ₹ are fine.
const NON_LATIN_LETTER_RE = /(?!\p{Script=Latin})\p{L}/u;
export function hasNonLatinScript(text) {
  return NON_LATIN_LETTER_RE.test(String(text || ''));
}

// Words (letters plus combining marks, so Devanagari vowel signs stay attached)
// that contain any non-Latin letter.
const WORD_RE = /[\p{L}\p{M}]+/gu;
// Greek letters used as science/maths symbols in English text: Q = UAΔT,
// ΔP, μm, λ, η, ρ, σ. A word whose only non-Latin letters are at most
// MAX_GREEK_SYMBOLS Greek letters is a symbol, not Greek prose, so it passes.
// A real Greek word ("Ελληνικά") still fails.
const GREEK_LETTER_RE = /\p{Script=Greek}/gu;
const MAX_GREEK_SYMBOLS = 3;
function isGreekSymbolWord(word) {
  const nonLatin = [...word].filter((ch) => hasNonLatinScript(ch));
  const greek = word.match(GREEK_LETTER_RE) || [];
  return nonLatin.length > 0 && nonLatin.length === greek.length && greek.length <= MAX_GREEK_SYMBOLS;
}

function nonLatinWords(text) {
  return (String(text || '').match(WORD_RE) || []).filter((w) => hasNonLatinScript(w) && !isGreekSymbolWord(w));
}

// Non-Latin words in `text` that do NOT appear exactly in `allowedText`
// (e.g. a brand or scheme name in the project's own company data).
export function unexpectedNonLatinWords(text, allowedText = '') {
  const allowed = new Set(nonLatinWords(allowedText));
  return nonLatinWords(text).filter((w) => !allowed.has(w));
}

// Same check on HTML, ignoring tags and attributes (e.g. a URL). With
// `allowedText`, non-Latin words found exactly in it are allowed.
export function htmlHasNonLatinScript(html, { allowedText = '' } = {}) {
  return unexpectedNonLatinWords(String(html || '').replace(/<[^>]*>/g, ' '), allowedText).length > 0;
}

const SCALE = { lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, crore: 1e7, crores: 1e7, cr: 1e7 };
const UNIT_RE = '(?:lakhs?|lacs?|crores?|cr)';
// "6.5 crore", "1.14 lakh", "6.14 lakh crore", "20 lakh crore", "12 cr"
const INDIAN_AMOUNT_RE = new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)\\s*(${UNIT_RE})(?:\\s+(${UNIT_RE}))?\\b`, 'gi');
// Indian digit grouping: 1,00,000 / 12,34,56,789
const INDIAN_GROUPING_RE = /\b\d{1,2}(?:,\d{2})+,\d{3}\b/g;

function trimNumber(n) {
  return String(Number(n.toFixed(2)));
}

// 65000000 -> "65 million", 114000 -> "114,000", 6.14e12 -> "6.14 trillion"
export function formatInternational(n) {
  if (n >= 1e12) return `${trimNumber(n / 1e12)} trillion`;
  if (n >= 1e9) return `${trimNumber(n / 1e9)} billion`;
  if (n >= 1e6) return `${trimNumber(n / 1e6)} million`;
  return Math.round(n).toLocaleString('en-US');
}

// Rewrites lakh/crore amounts and Indian digit grouping in international
// format; everything else in the text is left exactly as it is.
export function toInternationalNumbers(text) {
  if (!text) return text;
  return String(text)
    .replace(INDIAN_AMOUNT_RE, (match, num, unit1, unit2) => {
      const value = Number(num.replace(/,/g, '')) * SCALE[unit1.toLowerCase()] * (unit2 ? SCALE[unit2.toLowerCase()] : 1);
      return Number.isFinite(value) ? formatInternational(value) : match;
    })
    .replace(INDIAN_GROUPING_RE, (m) => Number(m.replace(/,/g, '')).toLocaleString('en-US'));
}
