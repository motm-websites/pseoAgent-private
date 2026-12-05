import { createHash } from 'node:crypto';
import { generateText } from '../lib/aiProvider.js';

// ============================================================================
// Knowledge Extraction stage (additive, CLAUDE.md §14).
//
// Turns the plain free-text `company_data` string (and, optionally, richer
// scraped website text) into a validated, structured Knowledge Base object.
// This is a NEW pipeline stage — it does not replace or alter anything
// existing. It slots into the per-entry generation chain AFTER the site is
// read (readSite.js's readSiteProfile()) and BEFORE competitor research
// (competitorResearch.js's researchCompetitors()) — see publishEntry.js's
// getContentForEntry(), the one call site this stage is wired into.
//
// Integration principle: pagePlanner.js/contentWriter.js/plannerAgent.js all
// accept `companyData` as a plain string and always will — this module never
// changes their code. Instead, mergeKnowledgeBaseIntoCompanyData() folds the
// extracted Knowledge Base back into that SAME string parameter, so those
// files benefit from richer input without a single line of their own code
// changing.
// ============================================================================

const LOG = '[pseo:knowledge-extraction]';
const MAX_TOKENS = 8000; // headroom for products/services/faqs/entities lists

// Cost control: a project's company data is the same for every page, so the
// AI's parsed extraction is kept in memory, keyed by a hash of exactly what
// the AI is sent (prompt + provider + model + light-model override), and
// reused for the next page instead of paying for the same call again. Only a
// successful, parsed response is kept; normalizeKnowledgeBase() still runs
// fresh every time, so siteProfile-dependent fields stay current. Cleared on
// restart, and a change to company data changes the key.
const KB_CACHE_MAX = 200;
const kbCache = new Map();

function kbCacheKey(prompt, aiConfig) {
  return createHash('sha256')
    .update([aiConfig?.provider || '', aiConfig?.model || '', process.env.PSEO_MODEL_LIGHT || '', prompt].join('\u0000'))
    .digest('hex');
}

function kbCacheGet(key) {
  if (!kbCache.has(key)) return undefined;
  const value = kbCache.get(key);
  kbCache.delete(key); // refresh recency
  kbCache.set(key, value);
  return value;
}

function kbCacheSet(key, value) {
  kbCache.set(key, value);
  while (kbCache.size > KB_CACHE_MAX) kbCache.delete(kbCache.keys().next().value);
}

export function clearKnowledgeBaseCache() {
  kbCache.clear();
}

// ---- field coercion helpers — every field is normalized to its expected
// shape rather than trusted as-is, so a missing or malformed field from
// Claude degrades to null/[] instead of propagating a wrong shape downstream
// (CLAUDE.md's "handle missing fields gracefully" requirement). ----

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function asStringOrNull(v) {
  return isNonEmptyString(v) ? v.trim() : null;
}

function asStringArray(v) {
  if (!Array.isArray(v)) return [];
  return v.filter(isNonEmptyString).map((item) => item.trim());
}

// products/services: [{ name, description }]
function asNamedItemArray(v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((item) => item && typeof item === 'object' && isNonEmptyString(item.name))
    .map((item) => ({ name: item.name.trim(), description: asStringOrNull(item.description) }));
}

function asLocationArray(v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const city = asStringOrNull(item.city);
      const region = asStringOrNull(item.region);
      const country = asStringOrNull(item.country);
      const raw = asStringOrNull(item.raw) || [city, region, country].filter(Boolean).join(', ');
      return { city, region, country, raw };
    })
    .filter((loc) => loc.raw); // drop a location with nothing usable in it
}

function asFaqArray(v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((item) => item && typeof item === 'object' && isNonEmptyString(item.question) && isNonEmptyString(item.answer))
    .map((item) => ({ question: item.question.trim(), answer: item.answer.trim() }));
}

function asEntityArray(v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((item) => item && typeof item === 'object' && isNonEmptyString(item.name))
    .map((item) => ({ name: item.name.trim(), type: asStringOrNull(item.type) || 'unknown' }));
}

function asContactInformation(v) {
  const obj = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  return {
    email: asStringOrNull(obj.email),
    phone: asStringOrNull(obj.phone),
    address: asStringOrNull(obj.address),
    contactPageUrl: asStringOrNull(obj.contactPageUrl),
  };
}

// internalPages is deliberately NEVER read from Claude's output — it's
// populated straight from siteProfile.existingPages (readSite.js's already-
// computed, already-accurate list of real routes), so this stage can never
// hallucinate a page that doesn't exist and never spends output tokens
// re-deriving something already known.
function buildInternalPagesFromSiteProfile(siteProfile) {
  if (!siteProfile || !Array.isArray(siteProfile.existingPages)) return [];
  return siteProfile.existingPages
    .filter((p) => p && isNonEmptyString(p.path))
    .map((p) => ({ path: p.path, title: isNonEmptyString(p.title) ? p.title : p.path }));
}

// Same shape every time, whatever went wrong — matches readSite.js's
// emptyProfile() / competitorResearch.js's emptyResult() convention, so a
// caller never has to guard against a missing key, only against null/empty
// values within it.
function emptyKnowledgeBase({ siteProfile, sourceFields, errors }) {
  return {
    companyName: null,
    companyDescription: null,
    products: [],
    services: [],
    industries: [],
    targetAudience: [],
    locations: [],
    certifications: [],
    valuePropositions: [],
    faqs: [],
    keywords: [],
    entities: [],
    internalPages: buildInternalPagesFromSiteProfile(siteProfile),
    contactInformation: { email: null, phone: null, address: null, contactPageUrl: null },
    trustSignals: [],
    toneOfVoice: null,
    meta: { extractedAt: new Date().toISOString(), sourceFields, errors },
  };
}

// Validates + normalizes Claude's raw parsed JSON into the Knowledge Base
// schema field-by-field (see emptyKnowledgeBase for the full shape).
function normalizeKnowledgeBase(parsed, { siteProfile, sourceFields }) {
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  return {
    companyName: asStringOrNull(obj.companyName),
    companyDescription: asStringOrNull(obj.companyDescription),
    products: asNamedItemArray(obj.products),
    services: asNamedItemArray(obj.services),
    industries: asStringArray(obj.industries),
    targetAudience: asStringArray(obj.targetAudience),
    locations: asLocationArray(obj.locations),
    certifications: asStringArray(obj.certifications),
    valuePropositions: asStringArray(obj.valuePropositions),
    faqs: asFaqArray(obj.faqs),
    keywords: asStringArray(obj.keywords),
    entities: asEntityArray(obj.entities),
    internalPages: buildInternalPagesFromSiteProfile(siteProfile),
    contactInformation: asContactInformation(obj.contactInformation),
    trustSignals: asStringArray(obj.trustSignals),
    toneOfVoice: asStringOrNull(obj.toneOfVoice),
    meta: { extractedAt: new Date().toISOString(), sourceFields, errors: [] },
  };
}

// Bakes in the same "never invent facts" discipline every existing PSEO
// prompt already enforces (plannerAgent.js/pagePlanner.js/contentWriter.js).
// internalPages is deliberately NOT requested here — see
// buildInternalPagesFromSiteProfile above for why.
function buildExtractionPrompt({ companyData, scrapedText }) {
  return `You are extracting structured business information from a company's own data, to build a reusable Knowledge Base for that company's content pipeline.

Company data:
${companyData || 'None provided'}

Additional scraped website context:
${scrapedText || 'None provided'}

Extract ONLY information that is actually supported by the text above. If a category has no support in the text, return null (for a single value) or an empty array (for a list) — NEVER invent, guess, or infer information that isn't genuinely present.

Output STRICT JSON only — no prose before or after, no markdown code fences. The output must be a single JSON object with exactly this shape:
{
  "companyName": "string or null",
  "companyDescription": "string or null",
  "products": [{ "name": "string", "description": "string or null" }],
  "services": [{ "name": "string", "description": "string or null" }],
  "industries": ["string"],
  "targetAudience": ["string"],
  "locations": [{ "city": "string or null", "region": "string or null", "country": "string or null", "raw": "string" }],
  "certifications": ["string"],
  "valuePropositions": ["string"],
  "faqs": [{ "question": "string", "answer": "string" }],
  "keywords": ["string"],
  "entities": [{ "name": "string", "type": "string" }],
  "contactInformation": { "email": "string or null", "phone": "string or null", "address": "string or null", "contactPageUrl": "string or null" },
  "trustSignals": ["string"],
  "toneOfVoice": "string or null"
}`;
}

// Strips an accidental ``` or ```json fence — same defensive pattern
// duplicated across every PSEO Claude-calling module (plannerAgent.js,
// pagePlanner.js, contentWriter.js, readSite.js) rather than shared, per
// this codebase's own small-per-file-helper convention.
function stripCodeFence(text) {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
}

// Extracts a structured Knowledge Base from a company's existing free-text
// company_data (and, optionally, richer scraped website text). Does NOT
// write to Supabase itself — same separation-of-concerns convention as
// generatePlan()/readSiteProfile() (the caller owns persistence).
//
// Deliberately NEVER THROWS, unlike pagePlanner.js's planPage() — a failed
// or partial extraction should never break page generation; it should just
// mean less enrichment, so the pipeline falls back to the plain companyData
// string it already used before this stage existed. Every failure mode (no
// input text, a failed Claude call, unparseable/malformed JSON) degrades to
// the same emptyKnowledgeBase() shape with `meta.errors` populated — same
// "never throw, always the same shape" convention as readSite.js's
// readSiteProfile() and competitorResearch.js's researchCompetitors().
// `aiConfig` (optional — { provider, model, generateTextImpl }) is normally a
// project's persisted ai_provider/ai_model, threaded down from
// getContentForEntry() (publishEntry.js). Omitting it falls back to
// aiProvider.js's own env-based default.
// `useCache` defaults to on for real calls and off when a test injects
// generateTextImpl, so existing tests keep seeing one AI call per extraction.
export async function extractKnowledgeBase({ companyData, scrapedText, siteProfile, aiConfig, useCache = !aiConfig?.generateTextImpl }) {
  const sourceFields = [];
  if (companyData) sourceFields.push('companyData');
  if (scrapedText) sourceFields.push('scrapedText');
  if (siteProfile) sourceFields.push('siteProfile');

  console.log(`${LOG} starting — sourceFields=${sourceFields.join(',') || 'none'}`);

  if (!companyData && !scrapedText) {
    console.log(`${LOG} no company data or scraped text provided — returning empty Knowledge Base`);
    return emptyKnowledgeBase({ siteProfile, sourceFields, errors: ['No company data or scraped text provided'] });
  }

  const prompt = buildExtractionPrompt({ companyData, scrapedText });

  const cacheKey = useCache ? kbCacheKey(prompt, aiConfig) : null;
  const cached = cacheKey ? kbCacheGet(cacheKey) : undefined;
  if (cached !== undefined) {
    const knowledgeBase = normalizeKnowledgeBase(structuredClone(cached), { siteProfile, sourceFields });
    console.log(`${LOG} reused cached extraction for identical company data (no AI call) — companyName=${knowledgeBase.companyName || 'null'}`);
    return knowledgeBase;
  }

  // Streaming, not a non-streaming call — same confirmed-necessary reason as
  // every other PSEO AI call (plannerAgent.js/pagePlanner.js/
  // contentWriter.js): a non-streaming call hangs once the response is long
  // enough, and a full Knowledge Base (products/services/faqs/entities) can
  // easily qualify. aiProvider.js streams for both providers for exactly
  // this reason.
  const callAi = aiConfig?.generateTextImpl || generateText;
  let fullText = '';
  try {
    console.log(`${LOG} calling AI provider (streaming) — promptLength=${prompt.length}`);
    fullText = await callAi({ prompt, maxTokens: MAX_TOKENS, provider: aiConfig?.provider, model: aiConfig?.model, stage: 'knowledge-extraction' });
    console.log(`${LOG} AI provider stream completed — fullText.length=${fullText.length}`);
  } catch (err) {
    console.error(`${LOG} AI provider call failed:`, err);
    return emptyKnowledgeBase({ siteProfile, sourceFields, errors: [`AI provider call failed: ${err.message}`] });
  }

  let parsed;
  try {
    parsed = JSON.parse(stripCodeFence(fullText));
  } catch (err) {
    console.error(`${LOG} failed to parse AI provider response as JSON:`, err);
    return emptyKnowledgeBase({ siteProfile, sourceFields, errors: [`Failed to parse extraction response: ${err.message}`] });
  }

  if (cacheKey && parsed && typeof parsed === 'object') kbCacheSet(cacheKey, structuredClone(parsed));
  const knowledgeBase = normalizeKnowledgeBase(parsed, { siteProfile, sourceFields });
  console.log(
    `${LOG} done — companyName=${knowledgeBase.companyName || 'null'} products=${knowledgeBase.products.length} ` +
      `services=${knowledgeBase.services.length} faqs=${knowledgeBase.faqs.length} keywords=${knowledgeBase.keywords.length} ` +
      `internalPages=${knowledgeBase.internalPages.length}`
  );
  return knowledgeBase;
}

// Turns a structured Knowledge Base into a readable text block for merging
// into the plain-string `companyData` every PSEO Claude prompt already
// accepts. Returns '' when the Knowledge Base has nothing meaningful in it
// (a failed or fact-free extraction) — so merging is always a safe no-op.
// internalPages is deliberately omitted from this text: it's structural
// navigation data, not company-fact prose, and planPage()/writePageContent()
// already receive the real page list separately via siteProfile.existingPages.
export function formatKnowledgeBaseText(kb) {
  if (!kb) return '';
  const lines = [];

  if (kb.companyName) lines.push(`Company name: ${kb.companyName}`);
  if (kb.companyDescription) lines.push(`Description: ${kb.companyDescription}`);
  if (kb.products.length) {
    lines.push(`Products: ${kb.products.map((p) => (p.description ? `${p.name} (${p.description})` : p.name)).join('; ')}`);
  }
  if (kb.services.length) {
    lines.push(`Services: ${kb.services.map((s) => (s.description ? `${s.name} (${s.description})` : s.name)).join('; ')}`);
  }
  if (kb.industries.length) lines.push(`Industries served: ${kb.industries.join(', ')}`);
  if (kb.targetAudience.length) lines.push(`Target audience: ${kb.targetAudience.join(', ')}`);
  if (kb.locations.length) lines.push(`Locations: ${kb.locations.map((l) => l.raw).join('; ')}`);
  if (kb.certifications.length) lines.push(`Certifications: ${kb.certifications.join(', ')}`);
  if (kb.valuePropositions.length) lines.push(`Value propositions: ${kb.valuePropositions.join('; ')}`);
  if (kb.faqs.length) lines.push(`Known FAQs:\n${kb.faqs.map((f) => `- Q: ${f.question}\n  A: ${f.answer}`).join('\n')}`);
  if (kb.keywords.length) lines.push(`Relevant keywords: ${kb.keywords.join(', ')}`);
  if (kb.entities.length) lines.push(`Named entities: ${kb.entities.map((e) => `${e.name} (${e.type})`).join(', ')}`);
  const contactParts = [kb.contactInformation?.email, kb.contactInformation?.phone, kb.contactInformation?.address, kb.contactInformation?.contactPageUrl].filter(Boolean);
  if (contactParts.length) lines.push(`Contact information: ${contactParts.join(' | ')}`);
  if (kb.trustSignals.length) lines.push(`Trust signals: ${kb.trustSignals.join(', ')}`);
  if (kb.toneOfVoice) lines.push(`Tone of voice: ${kb.toneOfVoice}`);

  if (!lines.length) return '';
  return `Structured company knowledge base (extracted, use alongside the notes above):\n${lines.join('\n')}`;
}

// Merges the Knowledge Base's text form into the existing companyData
// string — the actual integration point that lets pagePlanner.js/
// contentWriter.js/plannerAgent.js benefit from extraction WITHOUT their own
// code changing at all (they only ever see a string). Returns the ORIGINAL
// companyData unchanged whenever the Knowledge Base is empty (a failed or
// fact-free extraction), so a Knowledge Extraction failure is always a
// silent no-op for the rest of the pipeline, never a new failure mode.
export function mergeKnowledgeBaseIntoCompanyData(companyData, knowledgeBase) {
  const kbText = formatKnowledgeBaseText(knowledgeBase);
  if (!kbText) return companyData;
  return companyData ? `${companyData}\n\n${kbText}` : kbText;
}
