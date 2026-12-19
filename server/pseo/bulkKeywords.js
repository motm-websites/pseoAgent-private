import Papa from 'papaparse';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import * as cheerio from 'cheerio';
import OpenAI from 'openai';
import { generateText, defaultModelFor, validateProviderModel } from '../lib/aiProvider.js';
import { recordUsage } from '../lib/aiUsage.js';
import { slugifyForFile } from './staticPageRenderer.js';
import { getContentType, pageContentType, describeConcreteTypes, CONCRETE_TYPES } from './contentTypes.js';

// "Automated pages" (bulk) — keyword intake for big batches (up to
// MAX_BULK_KEYWORDS pages in one go, vs. 20 for the normal flows).
//
// Two ways in, one way out:
//   1. parseKeywordFile(): a .csv / .xlsx / .docx / .txt the user uploads.
//   2. researchKeywords(): no file — OpenAI reads the site and searches the
//      web (Responses API web_search tool, so it does NOT depend on SerpAPI)
//      and proposes ~100 keywords.
// Both lists then go through dedupeKeywords() (exact duplicates removed,
// near-duplicates flagged, plus a "same template, one word swapped" warning — Google's
// scaled-content-abuse policy) and checkRelevance() (one AI call that scores
// each keyword against the site). Nothing here writes to the database.

const LOG = '[pseo:bulk]';

export const MAX_BULK_KEYWORDS = 200;
export const RESEARCH_TARGET = 100;
// AI research can be asked for up to this many (the daily drip's maximum,
// dripCampaigns.js MAX_DRIP_KEYWORDS); "Generate all now" still takes at most
// MAX_BULK_KEYWORDS of them.
export const MAX_RESEARCH_KEYWORDS = 1000;
// Keywords asked for per AI research round (one web-search request each).
const RESEARCH_ROUND_SIZE = 150;
const MAX_KEYWORD_LENGTH = 150;
const MAX_KEYWORD_WORDS = 15;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// A low score is flagged on the review screen, never removed automatically.
export const RELEVANCE_FLAG_BELOW = 5;
// "plumber in *" ×12 → warn. Location/variant pages are legitimate, but a
// large share of one template is the classic scaled-content pattern.
const TEMPLATE_WARN_AT = 10;

export const SUPPORTED_EXTENSIONS = ['csv', 'xlsx', 'docx', 'txt'];

// ---------------------------------------------------------------------------
// Cleaning
// ---------------------------------------------------------------------------

// Strips a real list marker ("1. ", "1) ", "- ", "* ", "• ": a marker
// followed by a space) and one pair of wrapping quotes; collapses spaces.
// The keyword itself is never touched: "3-phase motor", "12-volt charger" and
// "2024: SEO trends" stay exactly as typed. Returns '' when nothing is left.
const LIST_MARKER = /^(?:\d{1,4}[.)]|[-*•·▪◦‣–—])\s+/;
const WRAPPING_QUOTES = /^["'“‘`](.*)["'”’`]$/;
export function cleanKeyword(raw) {
  let s = String(raw ?? '')
    .replace(/[​-‍﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(LIST_MARKER, '');
  const quoted = WRAPPING_QUOTES.exec(s);
  if (quoted) s = quoted[1];
  return s.trim();
}

function looksLikeKeyword(s) {
  return s.length > 1 && s.length <= MAX_KEYWORD_LENGTH && s.split(' ').length <= MAX_KEYWORD_WORDS;
}

const HEADER_WORDS = new Set(['keyword', 'keywords', 'search term', 'search terms', 'query', 'queries', 'term', 'terms', 'phrase', 'phrases']);

// ---------------------------------------------------------------------------
// File parsing
// ---------------------------------------------------------------------------

function normalizeHeader(h) {
  return String(h ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

// Rows (array of arrays) → candidates. A header row is used when it names a
// keyword column; otherwise every row is data and column 0 is the keyword.
export function rowsToCandidates(rows) {
  const clean = (rows || []).filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim()));
  if (!clean.length) return [];
  const header = clean[0].map(normalizeHeader);
  const keywordIdx = header.findIndex((h) => ['keyword', 'keywords', 'searchterm', 'query', 'term', 'phrase'].includes(h));
  const hasHeader = keywordIdx !== -1;
  const kIdx = hasHeader ? keywordIdx : 0;
  const topicIdx = hasHeader ? header.indexOf('topic') : -1;
  const typeIdx = hasHeader ? header.findIndex((h) => h === 'pagetype' || h === 'type') : -1;
  const out = [];
  for (const row of hasHeader ? clean.slice(1) : clean) {
    out.push({
      keyword: String(row[kIdx] ?? ''),
      topic: topicIdx !== -1 ? String(row[topicIdx] ?? '').trim() || null : null,
      page_type: typeIdx !== -1 ? String(row[typeIdx] ?? '').trim() || null : null,
    });
  }
  return out;
}

// Plain lines (txt, docx) → candidates: one keyword per line, exactly as
// written. A comma or semicolon is part of the keyword ("plumber, pune" is
// one keyword), never a separator.
export function linesToCandidates(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) out.push({ keyword: trimmed, topic: null, page_type: null });
  }
  return out;
}

function colIndex(ref) {
  const letters = String(ref || '').replace(/\d+/g, '').toUpperCase();
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, n - 1);
}

// Reads the FIRST worksheet of an .xlsx. Hand-rolled on purpose: the npm
// `xlsx` package has unpatched CVEs (see POST /entries/upload's comment),
// and an .xlsx is just zipped XML — jszip (already a mammoth dependency)
// plus cheerio's XML mode cover what we need: cell text, shared strings and
// inline strings. Formulas are read as their cached value.
export async function parseXlsx(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const sharedXml = await zip.file('xl/sharedStrings.xml')?.async('string');
  const shared = [];
  if (sharedXml) {
    const $s = cheerio.load(sharedXml, { xmlMode: true });
    $s('si').each((_, si) => {
      shared.push($s(si).find('t').map((__, t) => $s(t).text()).get().join(''));
    });
  }
  // First sheet in workbook order, falling back to sheet1.xml.
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const wbXml = await zip.file('xl/workbook.xml')?.async('string');
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string');
  if (wbXml && relsXml) {
    const $w = cheerio.load(wbXml, { xmlMode: true });
    const rid = $w('sheet').first().attr('r:id');
    const $r = cheerio.load(relsXml, { xmlMode: true });
    const target = rid && $r(`Relationship[Id="${rid}"]`).attr('Target');
    if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
  }
  const sheetXml = await zip.file(sheetPath)?.async('string');
  if (!sheetXml) throw new Error('Could not find a worksheet in this Excel file');
  const $ = cheerio.load(sheetXml, { xmlMode: true });
  const rows = [];
  $('sheetData > row').each((_, rowEl) => {
    const row = [];
    $(rowEl)
      .children('c')
      .each((__, c) => {
        const $c = $(c);
        const type = $c.attr('t');
        let value = '';
        if (type === 's') value = shared[Number($c.children('v').text())] ?? '';
        else if (type === 'inlineStr') value = $c.find('is t').map((___, t) => $(t).text()).get().join('');
        else value = $c.children('v').text();
        row[colIndex($c.attr('r'))] = value;
      });
    rows.push(Array.from(row, (v) => v ?? ''));
  });
  return rows;
}

// buffer + filename → { candidates, warnings }. Throws (with a message meant
// for the user) on an unsupported or unreadable file.
export async function parseKeywordFile({ buffer, filename }) {
  const ext = (String(filename || '').split('.').pop() || '').toLowerCase();
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    const hint = ext === 'xls' ? ' Please save it as .xlsx (Excel → Save As → Excel Workbook).' : ext === 'doc' ? ' Please save it as .docx.' : '';
    throw new Error(`".${ext}" files aren't supported. Use CSV, Excel (.xlsx), Word (.docx) or a text file (.txt).${hint}`);
  }
  if (!buffer?.length) throw new Error('The file is empty');
  if (buffer.length > MAX_FILE_BYTES) throw new Error('The file is too large (max 5 MB)');

  let raw;
  try {
    if (ext === 'csv') {
      const parsed = Papa.parse(buffer.toString('utf-8').replace(/^﻿/, '').trim(), { skipEmptyLines: true });
      raw = rowsToCandidates(parsed.data);
    } else if (ext === 'xlsx') {
      raw = rowsToCandidates(await parseXlsx(buffer));
    } else if (ext === 'docx') {
      const { value } = await mammoth.extractRawText({ buffer });
      raw = linesToCandidates(value);
    } else {
      raw = linesToCandidates(buffer.toString('utf-8').replace(/^﻿/, ''));
    }
  } catch (err) {
    throw new Error(`Could not read this file: ${err.message}`);
  }
  // SCRUM-164: a blank file (e.g. an empty Excel workbook, which still has
  // bytes) is refused as empty, not passed on or reported as "no keywords".
  if (!raw.some((c) => String(c?.keyword || '').trim())) {
    throw new Error('The file is empty. Add one keyword per line (or per row in the first column) and upload it again.');
  }

  const warnings = [];
  const candidates = [];
  let tooLong = 0;
  for (const c of raw) {
    const keyword = cleanKeyword(c.keyword);
    if (!keyword || HEADER_WORDS.has(keyword.toLowerCase())) continue;
    if (!looksLikeKeyword(keyword)) {
      tooLong++;
      continue;
    }
    // Typed/uploaded by the user: used exactly as written (exact_keyword).
    candidates.push({ ...c, keyword, exact: true });
  }
  if (tooLong) warnings.push(`Skipped ${tooLong} line(s) that look like sentences or paragraphs rather than keywords.`);
  if (!candidates.length) throw new Error('No keywords found in this file. Put one keyword per line (or per row in the first column).');
  return { candidates, warnings };
}

// ---------------------------------------------------------------------------
// Dedupe
// ---------------------------------------------------------------------------

// Words that don't change what a page is about. "best plumber pune" and
// "plumber in pune" are the same page.
const FILLER = new Set(['a', 'an', 'the', 'in', 'for', 'of', 'to', 'and', 'on', 'at', 'with', 'near', 'me', 'best', 'top', 'good', 'online', 'my', 'your', 'how', 'what', 'is', 'are', 'vs', 'versus']);

function stem(w) {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith('es') && /(ch|sh|x|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

export function keywordTokens(keyword) {
  return String(keyword || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(stem);
}

export function coreTokens(tokens) {
  const core = tokens.filter((t) => !FILLER.has(t));
  return core.length ? core : tokens;
}

export function jaccard(a, b) {
  const A = new Set(a);
  const B = new Set(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

const NEAR_DUPLICATE_THRESHOLD = 0.8;

// items: [{ keyword, ... }]; existing: keywords already in this project.
// Only true duplicates are removed: the same keyword (ignoring case) or one
// that would get the same page address (slugifyForFile(): "plumber, pune" and
// "plumber pune" would overwrite each other). Near-duplicates are kept and
// flagged for the user to decide: item.flag = { reason: 'near-duplicate' |
// 'similar-in-project', similarTo }.
// Returns { kept, removed: [{ keyword, reason, similarTo }], warnings }.
// `clean: false` keeps each keyword exactly as given (trim only), for the
// keyword box of Create new pages / Setup.
export function dedupeKeywords(items, existing = [], { clean = true } = {}) {
  const meta = (k) => {
    const core = coreTokens(keywordTokens(k));
    return { keyword: k, core, coreKey: [...new Set(core)].sort().join(' '), exact: String(k || '').trim().toLowerCase(), slug: slugifyForFile(k) };
  };
  const existingList = (existing || []).filter(Boolean).map(meta);
  const kept = [];
  const keptMeta = [];
  const removed = [];
  for (const item of items || []) {
    const keyword = clean ? cleanKeyword(item?.keyword) : String(item?.keyword ?? '').trim();
    if (!keyword) continue;
    const m = meta(keyword);

    const sameInProject = existingList.find((e) => e.exact === m.exact) || existingList.find((e) => e.slug === m.slug);
    if (sameInProject) {
      removed.push({ keyword, reason: sameInProject.exact === m.exact ? 'already-in-project' : 'same-url', similarTo: sameInProject.keyword });
      continue;
    }
    const sameInList = keptMeta.find((k) => k.exact === m.exact) || keptMeta.find((k) => k.slug === m.slug);
    if (sameInList) {
      removed.push({ keyword, reason: sameInList.exact === m.exact ? 'duplicate' : 'same-url', similarTo: sameInList.keyword });
      continue;
    }
    const similarInList = keptMeta.find((k) => k.coreKey === m.coreKey || jaccard(k.core, m.core) >= NEAR_DUPLICATE_THRESHOLD);
    const similarInProject = !similarInList && existingList.find((e) => e.coreKey === m.coreKey);
    const flag = similarInList
      ? { reason: 'near-duplicate', similarTo: similarInList.keyword }
      : similarInProject
        ? { reason: 'similar-in-project', similarTo: similarInProject.keyword }
        : null;
    keptMeta.push(m);
    kept.push({ ...item, keyword, ...(flag ? { flag } : {}) });
  }
  return { kept, removed, warnings: templateWarnings(kept) };
}

// Finds big groups of keywords that are identical apart from one word
// ("plumber in pune", "plumber in nashik", ...).
export function templateWarnings(items) {
  const groups = new Map();
  for (const { keyword } of items || []) {
    const words = String(keyword).toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length < 2) continue;
    const seen = new Set();
    for (let i = 0; i < words.length; i++) {
      const pattern = [...words.slice(0, i), '*', ...words.slice(i + 1)].join(' ');
      if (seen.has(pattern)) continue;
      seen.add(pattern);
      groups.set(pattern, (groups.get(pattern) || 0) + 1);
    }
  }
  return [...groups.entries()]
    .filter(([, n]) => n >= TEMPLATE_WARN_AT)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(
      ([pattern, n]) =>
        `${n} keywords follow the same pattern "${pattern}". Google can treat many near-identical pages as spam, so keep only the ones where each page will have genuinely different, useful content.`
    );
}

// ---------------------------------------------------------------------------
// AI helpers
// ---------------------------------------------------------------------------

// OpenAI only (team decision). A project still saved on another provider
// uses the server's default OpenAI model for these steps.
export function resolveOpenAiModel(aiConfig) {
  if (aiConfig?.provider === 'openai' && aiConfig.model && validateProviderModel('openai', aiConfig.model).valid) return aiConfig.model;
  return defaultModelFor('openai');
}

export function parseJsonObject(text) {
  const s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

function siteBlock(site) {
  const text = (v, max) => String(v || '').slice(0, max);
  return `Company: ${site.companyName || 'Unknown'}
Website: ${site.liveUrl || 'Unknown'}
What the company does (from their own data):
${text(site.companyData, 4000) || 'Not available'}

Text from their website:
${text(site.scrapedText, 6000) || 'Not available'}`;
}

let openaiClient;
function defaultResponses(params) {
  if (!openaiClient) openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return openaiClient.responses.create(params);
}

// The chosen content type's keyword rules (contentTypes.js). '' for no type,
// so the prompt stays exactly as before.
function contentTypeRules(contentType, count) {
  const type = getContentType(contentType);
  if (!type) return { intents: '- Mix of intents: services, problems/questions, guides, comparisons, costs, industries or locations served (only if the site shows it serves them).', length: '2 to 8 words', jsonType: '' };
  const pillars = Math.max(1, Math.ceil(count / 20));
  const rules =
    type.id === 'mixed'
      ? `- Content types: ${type.keywordRules} Never use "mixed" as a type. The types:\n${describeConcreteTypes()}\n- At most ${pillars} pillar keyword(s) in this list.`
      : `- Content type "${type.label}": every keyword must fit it. ${type.keywordRules}`;
  return { intents: rules, length: type.id === 'pillar' ? '1 to 3 words' : '1 to 10 words', jsonType: type.id === 'mixed' ? `,"content_type":"${CONCRETE_TYPES.map((t) => t.id).join('|')}"` : '' };
}

function researchInstructions(count, avoid, contentType = null) {
  const typeRules = contentTypeRules(contentType, count);
  return `You are an SEO keyword researcher. Find ${count} search keywords that real people type into Google and that this company could rank for with a genuinely useful page on its own website.

Steps:
1. Visit the company's website and read what it actually sells or does, who it serves and where.
2. Search the web for what customers in this niche search for: questions, problems, services, comparisons, costs, locations the company really serves.
3. Pick keywords.

Rules:
- Every keyword must be clearly about what THIS company offers. No keywords for products, services or places it does not offer.
- Every keyword must need its own page: different search intent from every other keyword. Never produce word-order swaps, synonyms or "best X" / "X company" / "X services" variants of the same thing.
- Do not use competitor brand names.
${typeRules.intents}
- Lowercase, ${typeRules.length}, no punctuation except hyphens.
${avoid.length ? `- Do NOT repeat or rephrase any of these existing keywords or pages:\n${avoid.slice(0, 600).map((k) => `  - ${k}`).join('\n')}` : ''}

Answer with STRICT JSON only, no prose, no code fences:
{"keywords":[{"keyword":"...","topic":"one-line page angle","page_type":"guide|landing|blog|comparison|article","why":"one short sentence on why this fits the company"${typeRules.jsonType}}]}`;
}

function readResponseText(response) {
  let text = '';
  let searches = 0;
  let searchFailed = false;
  for (const item of response?.output || []) {
    if (item.type === 'web_search_call') {
      if (item.status === 'failed') searchFailed = true;
      if (item.action?.type === 'search') searches++;
    } else if (item.type === 'message') {
      for (const part of item.content || []) if (part.type === 'output_text') text += part.text;
    }
  }
  if (!text && typeof response?.output_text === 'string') text = response.output_text;
  return { text, searches, searchFailed };
}

// The content type a keyword is saved with: the chosen type, or for Mixed
// the AI's pick ('mixed' = picked later, when the page is generated).
// Nothing at all when no type was chosen (the entry is saved as before).
export function keywordContentType(chosen, aiPick) {
  const type = getContentType(chosen);
  if (!type) return {};
  if (type.id !== 'mixed') return { content_type: type.id };
  return { content_type: pageContentType(aiPick)?.id || 'mixed' };
}

function toCandidates(parsed, contentType = null) {
  const out = [];
  for (const k of parsed?.keywords || []) {
    const keyword = cleanKeyword(k?.keyword).toLowerCase();
    if (!keyword || !looksLikeKeyword(keyword)) continue;
    out.push({ keyword, topic: String(k?.topic || '').trim() || null, page_type: String(k?.page_type || '').trim() || null, why: String(k?.why || '').trim() || null, exact: false, ...keywordContentType(contentType, k?.content_type) }); // AI-researched: not typed by the user
  }
  return out;
}

// One research round. With web search first; if the web search tool errors
// out entirely, the same request is sent without it so the user still gets
// keywords (based on the site text only) and a clear note saying so.
async function researchRound({ site, count, avoid, model, responsesImpl, generateTextImpl, contentType = null }) {
  const input = siteBlock(site);
  const instructions = researchInstructions(count, avoid, contentType);
  try {
    const response = await responsesImpl({
      model,
      instructions,
      input,
      tools: [{ type: 'web_search' }],
      max_tool_calls: 8,
      max_output_tokens: 16000,
    });
    const { text, searches, searchFailed } = readResponseText(response);
    recordUsage({ stage: 'bulk-keyword-research', model, usage: response?.usage, webSearches: searches });
    const parsed = parseJsonObject(text);
    if (!parsed) throw new Error('The AI did not return a keyword list');
    return { candidates: toCandidates(parsed, contentType), webSearchUsed: searches > 0 && !searchFailed };
  } catch (err) {
    console.error(`${LOG} research with web search failed — retrying without web search: ${err.message}`);
  }
  const text = await generateTextImpl({
    prompt: `${instructions}\n\nYou cannot browse the web for this request: work only from the company information below.\n\n${input}`,
    maxTokens: 16000,
    provider: 'openai',
    model,
    stage: 'bulk-keyword-research',
  });
  const parsed = parseJsonObject(text);
  if (!parsed) throw new Error('The AI did not return a keyword list');
  return { candidates: toCandidates(parsed, contentType), webSearchUsed: false };
}

// site: { companyName, liveUrl, companyData, scrapedText }
// → { keywords, removed, warnings, webSearchUsed }
// contentType: the chosen content type id (contentTypes.js), or null for
// the research as it was before.
export async function researchKeywords({ site, count = RESEARCH_TARGET, existingKeywords = [], aiConfig, onProgress, contentType = null, responsesImpl = defaultResponses, generateTextImpl = generateText }) {
  const asked = Math.min(Math.max(1, Math.floor(Number(count)) || RESEARCH_TARGET), MAX_RESEARCH_KEYWORDS);
  // Pillar pages: about 1 per 20 keywords asked.
  const isPillar = getContentType(contentType)?.id === 'pillar';
  const target = isPillar ? Math.ceil(asked / 20) : asked;
  const model = resolveOpenAiModel(aiConfig);
  let webSearchUsed = false;
  const all = [];
  const removedAll = [];
  // Ask for ~20% extra so dedupe still leaves enough, at most
  // RESEARCH_ROUND_SIZE per round, plus 2 top-up rounds.
  const maxRounds = Math.ceil(target / RESEARCH_ROUND_SIZE) + 2;
  for (let round = 0; round < maxRounds; round++) {
    const keptSoFar = dedupeKeywords(all, existingKeywords).kept;
    const missing = target - keptSoFar.length;
    if (missing <= 0) break;
    onProgress?.(round === 0 ? 'Researching your site and the web' : `Finding ${missing} more keywords`);
    const ask = Math.min(RESEARCH_ROUND_SIZE, Math.ceil(missing * 1.2) + 5);
    const avoid = [...existingKeywords, ...keptSoFar.map((k) => k.keyword)];
    const { candidates, webSearchUsed: used } = await researchRound({ site, count: ask, avoid, model, responsesImpl, generateTextImpl, contentType });
    webSearchUsed = webSearchUsed || used;
    console.log(`${LOG} research round ${round + 1}: asked ${ask}, got ${candidates.length}, webSearch=${used}`);
    if (!candidates.length) break;
    all.push(...candidates);
  }
  const { kept, removed, warnings } = dedupeKeywords(all, existingKeywords);
  removedAll.push(...removed);
  const keywords = kept.slice(0, target);
  if (isPillar && asked > target) warnings.unshift(`Pillar pages each cover a whole area of your business, so about 1 per 20 keywords asked: ${target} instead of ${asked}.`);
  if (getContentType(contentType)?.id === 'location' && !keywords.length) {
    warnings.unshift('No places your business serves were found on your website, so no location keywords are suggested. Add the cities or regions you serve to your site, or upload your own list.');
  }
  if (!webSearchUsed) {
    warnings.unshift('Web search was not available, so these keywords are based on your website text only. Please review them carefully.');
  }
  return { keywords, removed: removedAll, warnings, webSearchUsed };
}

// Scores each keyword 0-10 for fit with the site. Adds { relevance, relevanceNote }
// to each item. Never throws: if the check fails, items come back unscored and
// a warning says so.
export async function checkRelevance({ site, items, aiConfig, generateTextImpl = generateText }) {
  if (!items?.length) return { items: [], warnings: [] };
  const model = resolveOpenAiModel(aiConfig);
  const scores = new Map();
  const BATCH = 120;
  try {
    for (let i = 0; i < items.length; i += BATCH) {
      const batch = items.slice(i, i + BATCH);
      const prompt = `You check whether SEO keywords fit a company's website. For each keyword, score 0-10 how well a page targeting it fits what this company actually offers (10 = core service, 5 = loosely related, 0 = unrelated or a different business). Judge only fit with the company, not search volume.

${siteBlock(site)}

Keywords (numbered):
${batch.map((it, j) => `${j + 1}. ${it.keyword}`).join('\n')}

Answer with STRICT JSON only: {"scores":[{"n":1,"score":8,"note":"max 12 words, only needed when score < ${RELEVANCE_FLAG_BELOW}"}]}`;
      const text = await generateTextImpl({ prompt, maxTokens: 8000, provider: 'openai', model, stage: 'bulk-keyword-relevance' });
      const parsed = parseJsonObject(text);
      for (const s of parsed?.scores || []) {
        const n = Number(s?.n);
        const score = Number(s?.score);
        if (Number.isInteger(n) && n >= 1 && n <= batch.length && Number.isFinite(score)) {
          scores.set(i + n - 1, { relevance: Math.max(0, Math.min(10, Math.round(score))), relevanceNote: String(s?.note || '').trim() || null });
        }
      }
    }
  } catch (err) {
    console.error(`${LOG} relevance check failed — returning unscored: ${err.message}`);
    return { items: items.map((it) => ({ ...it, relevance: null, relevanceNote: null })), warnings: ['The relevance check could not run, so keywords are not scored. Please review them yourself.'] };
  }
  const scored = items.map((it, idx) => ({ ...it, relevance: scores.get(idx)?.relevance ?? null, relevanceNote: scores.get(idx)?.relevanceNote ?? null }));
  const flagged = scored.filter((it) => it.relevance != null && it.relevance < RELEVANCE_FLAG_BELOW).length;
  return { items: scored, warnings: flagged ? [`${flagged} keyword(s) may not fit your site well. They are marked in the list.`] : [] };
}

// ---------------------------------------------------------------------------
// Start-request validation (POST /bulk/start)
// ---------------------------------------------------------------------------

const PAGE_TYPES = new Set(['guide', 'landing', 'blog', 'comparison', 'article']);

// → { ok, error } | { ok, items }
// `max`: MAX_BULK_KEYWORDS for "Generate all now"; the daily drip passes its
// own, larger cap (dripCampaigns.js MAX_DRIP_KEYWORDS).
export function validateBulkStartKeywords(keywords, { max = MAX_BULK_KEYWORDS } = {}) {
  if (!Array.isArray(keywords) || !keywords.length) return { ok: false, error: 'Add at least one keyword.' };
  if (keywords.length > max) return { ok: false, error: `At most ${max} keywords per batch (you sent ${keywords.length}).` };
  const items = [];
  for (const k of keywords) {
    const keyword = cleanKeyword(typeof k === 'string' ? k : k?.keyword);
    if (!keyword) continue;
    if (keyword.length > MAX_KEYWORD_LENGTH) return { ok: false, error: `This keyword is too long: "${keyword.slice(0, 60)}…"` };
    const topic = typeof k === 'object' && k?.topic ? String(k.topic).trim().slice(0, 300) : null;
    const pageType = typeof k === 'object' && k?.page_type ? String(k.page_type).trim().toLowerCase() : null;
    // exact: the user typed/uploaded/edited it (stored as exact_keyword); false for AI-researched keywords.
    // content_type: a known type id (contentTypes.js); otherwise left out, so the page is made as before.
    const contentType = typeof k === 'object' ? getContentType(k?.content_type)?.id : null;
    items.push({ keyword, topic: topic || null, page_type: PAGE_TYPES.has(pageType) ? pageType : null, exact: typeof k === 'string' || k?.exact !== false, ...(contentType ? { content_type: contentType } : {}) });
  }
  if (!items.length) return { ok: false, error: 'Add at least one keyword.' };
  return { ok: true, items };
}
