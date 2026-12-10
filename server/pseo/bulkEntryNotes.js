import { supabase } from '../lib/supabase.js';
import { generateText } from '../lib/aiProvider.js';
import { resolveOpenAiModel, parseJsonObject } from './bulkKeywords.js';
import { getContentType, pageContentType, describeConcreteTypes, CONCRETE_TYPES } from './contentTypes.js';

// "Create new pages" keywords come from the planner (plannerAgent.js) with a
// topic, page type and SEO / GEO / AEO notes, and the page planner
// (pagePlanner.js) builds each page's outline from them. Keywords from an
// "Automated pages" file or keyword research have none of that, so their
// outlines came out plainer. This fills the same fields for one keyword,
// whenever a page is generated fresh (auto-run, Regenerate, Retry: called
// from getContentForEntry() in publishEntry.js), so every path gives the
// page planner the same input. The keyword itself is never changed. OpenAI
// only.

const LOG = '[pseo:bulk-notes]';
const PAGE_TYPES = new Set(['guide', 'landing', 'blog', 'comparison', 'article']);

// Also for a Mixed page whose type is not picked yet: this same call picks it.
export function needsNotes(entry) {
  return Boolean(entry) && ((!entry.seo_notes && !entry.geo_notes && !entry.aeo_notes) || isUnpickedMixed(entry));
}

function isUnpickedMixed(entry) {
  return getContentType(entry?.content_type)?.id === 'mixed';
}

// The page's content type (contentTypes.js) for the prompt: its rules, or
// for an unpicked Mixed page, the list to pick from. '' without a type.
function contentTypeBlock(entry) {
  const type = pageContentType(entry.content_type);
  if (type) return `Content type: ${type.label} (page type ${type.pageType}). ${type.pageRules}\n`;
  if (isUnpickedMixed(entry)) return `Pick the content type that fits this keyword best, from:\n${describeConcreteTypes()}\n`;
  return '';
}

function buildPrompt({ entry, companyName, liveUrl, companyData }) {
  return `You are a programmatic SEO (PSEO) strategist planning ONE page for a company's website. The keyword is fixed; do not change it.

Company name: ${companyName || 'Not provided'}
Website: ${liveUrl || 'Not provided'}
Company data:
${String(companyData || 'None provided').slice(0, 6000)}

Keyword: "${entry.keyword}"
${entry.topic ? `Suggested angle: ${entry.topic}\n` : ''}${entry.page_type ? `Suggested page type: ${entry.page_type}\n` : ''}${contentTypeBlock(entry)}
Never invent facts about the company that aren't supported by the company data above. Plan for SEO (traditional search visibility), GEO (being cited by AI answer tools like ChatGPT/Perplexity), and AEO (featured snippets/voice answers) at once — the same three-part goal as this tool's normal planning.

Output STRICT JSON only — no prose, no markdown code fences — exactly:
{
  "topic": "string — the specific page topic/angle for this keyword",
  "page_type": "string — one of blog, article, landing, comparison, guide",
  "seo_notes": "string — traditional SEO reasoning",
  "geo_notes": "string — generative-engine-optimization reasoning",
  "aeo_notes": "string — answer-engine-optimization reasoning"${isUnpickedMixed(entry) ? `,\n  "content_type": "string — one of ${CONCRETE_TYPES.map((t) => t.id).join(', ')}"` : ''}
}`;
}

// → the fields to save ({ topic?, page_type?, seo_notes, geo_notes, aeo_notes }) or null.
export async function planNotesForEntry({ project, entry, companyData, generateTextImpl = generateText }) {
  const model = resolveOpenAiModel({ provider: project?.ai_provider || null, model: project?.ai_model || null });
  const text = await generateTextImpl({
    prompt: buildPrompt({ entry, companyName: project.company_name, liveUrl: project.source_url || project.live_url, companyData }),
    maxTokens: 1500,
    provider: 'openai',
    model,
    stage: 'bulk-entry-notes',
  });
  const parsed = parseJsonObject(text);
  if (!parsed) return null;
  const clean = (v, max) => String(v || '').trim().slice(0, max) || null;
  const fields = { seo_notes: clean(parsed.seo_notes, 1500), geo_notes: clean(parsed.geo_notes, 1500), aeo_notes: clean(parsed.aeo_notes, 1500) };
  if (!fields.seo_notes && !fields.geo_notes && !fields.aeo_notes) return null;
  if (!entry.topic && clean(parsed.topic, 300)) fields.topic = clean(parsed.topic, 300);
  // A Mixed page: the type the AI picked (never 'mixed'). Without a valid
  // pick it stays 'mixed', and the page is made as before.
  if (isUnpickedMixed(entry) && pageContentType(parsed.content_type)) fields.content_type = pageContentType(parsed.content_type).id;
  // A typed page's page type comes from its content type.
  const typed = pageContentType(fields.content_type || entry.content_type);
  const pageType = typed?.pageType || String(parsed.page_type || '').trim().toLowerCase();
  if (!entry.page_type && PAGE_TYPES.has(pageType)) fields.page_type = pageType;
  return fields;
}

// Returns the entry with notes added (and saved), or the entry unchanged
// when it already has notes or planning fails — never throws, a page is
// never held up by this step. `companyData`: the project's company data, as
// getContentForEntry() already loaded it.
export async function enrichEntryWithNotes({ project, entry, companyData = null, logTag = LOG, deps = {} }) {
  if (!needsNotes(entry)) return entry;
  try {
    const fields = await planNotesForEntry({ project, entry, companyData: typeof companyData === 'string' ? companyData : companyData ? JSON.stringify(companyData) : null, generateTextImpl: deps.generateTextImpl });
    if (!fields) {
      console.log(`${logTag} planning notes: no usable answer for "${entry.keyword}" — generating without them`);
      return entry;
    }
    const save = deps.saveFields || (async (id, f) => {
      const { error } = await supabase.from('lpb_pseo_entries').update(f).eq('id', id);
      if (error) throw new Error(error.message);
    });
    await save(entry.id, fields);
    console.log(`${logTag} planning notes added for "${entry.keyword}"${fields.page_type ? ` (page type ${fields.page_type})` : ''}${fields.content_type ? ` (content type ${fields.content_type})` : ''}`);
    return { ...entry, ...fields };
  } catch (err) {
    console.error(`${logTag} planning notes failed for "${entry.keyword}" — generating without them: ${err.message}`);
    return entry;
  }
}
