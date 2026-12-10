// Content types for "Automated pages": the user picks ONE in a popup, and
// both keyword research (bulkKeywords.js) and page generation (pagePlanner.js,
// contentWriter.js) follow it. Stored per page in lpb_pseo_entries.content_type.
// null = no type: the page is made exactly as before this feature.
// 'mixed' on a page = the AI picks its type in the planning-notes call
// (bulkEntryNotes.js) before the page is generated.
//
//   keywordRules: added to the keyword research prompt
//   pageRules:    added to the page planner prompt and the writer's shared
//                 page prefix (one per page, so OpenAI prompt caching still works)
//   wordRange:    used when Content Preferences sets no word count
//   pageType:     the planner's page type (guide | landing | blog | comparison | article)

export const CONTENT_TYPES = [
  {
    id: 'educational',
    label: 'Educational guides',
    shortDescription: 'Step-by-step how-to guides, checklists and best practices.',
    keywordRules:
      'Informational intent only: "how to", "guide to", "steps", "process", "checklist", "best practices", "tips" keywords that a customer of this company would search while learning to do something.',
    pageRules:
      'A step-by-step guide. A short introduction, then numbered steps as H2 sections (H3s for sub-steps). Include a checklist or summary section and a "Common mistakes" section. A soft CTA only at the end.',
    wordRange: { min: 1500, max: 2200 },
    pageType: 'guide',
  },
  {
    id: 'aeo',
    label: 'Direct answers (AEO)',
    shortDescription: 'One real buyer question per page, answered in the first lines.',
    keywordRules:
      'Real buyer questions, written as the question itself: starting with "what", "why", "how much", "can", "does", "which" or "when". One question per keyword.',
    pageRules:
      'The H1 is the question. The FIRST outline section must open with a plain 40-60 word answer to the question. Every other H2 is a follow-up question, and each section opens with a 1-2 sentence direct answer. Plan 6-10 FAQs. Short paragraphs and lists.',
    wordRange: { min: 900, max: 1400 },
    pageType: 'article',
  },
  {
    id: 'geo',
    label: 'AI citation pages (GEO)',
    shortDescription: 'Fact-dense pages built to be quoted by ChatGPT, Gemini and Perplexity.',
    keywordRules:
      'Fact-seeking keywords: "statistics", "standards", "specifications", "benchmarks", "cost of", "requirements", "trends" in this company\'s field.',
    pageRules:
      'Built to be quoted by AI answer engines (ChatGPT, Gemini, Perplexity, Google AI Overviews). The first outline section is a "Key takeaways" summary. Every statement must make sense on its own when quoted. Spell out named entities, standards and definitions in full. Use only the verified statistics given, each with its source. Add a summary table where the facts allow it.',
    wordRange: { min: 1500, max: 2500 },
    pageType: 'article',
  },
  {
    id: 'pillar',
    label: 'Pillar pages',
    shortDescription: 'Complete overviews of a whole area of the business.',
    keywordRules:
      'Broad head topics of 1-3 words, each covering a whole area of what this company offers.',
    pageRules:
      'A complete overview of the topic. Plan 8-12 H2 sections, each a summary of one sub-topic with internal links to the related pages on the site: definitions, types, benefits, process, costs, how to choose. FAQs at the end.',
    wordRange: { min: 3000, max: 4000 },
    pageType: 'guide',
  },
  {
    id: 'commercial',
    label: 'Service and product pages',
    shortDescription: 'Sales pages for what the company sells, with a clear call to action.',
    keywordRules:
      'Buyer intent: "[service] services", "[product] supplier", "manufacturer", "hire", "company", "price", "quote". "near me" only if the site shows a local business.',
    pageRules:
      'A sales page. The H1 states the offer. Sections: the problem, the solution, benefits, features, the process, proof (only real facts from the company data), pricing factors, then FAQs. The CTA appears near the top and again at the end.',
    wordRange: { min: 1000, max: 1600 },
    pageType: 'landing',
  },
  {
    id: 'industry',
    label: 'Industry and use-case pages',
    shortDescription: 'How the offer serves one industry or application.',
    keywordRules:
      '"[service] for [industry]" or "[product] for [application]". Only industries and applications the company can really serve, as shown on its site.',
    pageRules:
      'Written for one industry: its specific challenges, how the service solves each one, use cases, the standards in that industry, what to look for in a provider, FAQs and a CTA. The content must be specific to this industry, never a page that only swaps the industry name.',
    wordRange: { min: 1200, max: 1800 },
    pageType: 'landing',
  },
  {
    id: 'location',
    label: 'Location pages',
    shortDescription: 'The service in a city or region the business really serves.',
    keywordRules:
      '"[service] in [city/region]". Only places the company\'s website shows it really serves. If the website names no places it serves, return an empty keyword list.',
    pageRules:
      'The service in this place: local context, the service area, how to get started, FAQs and a CTA. Never invent an address, office, phone number or review.',
    wordRange: { min: 800, max: 1300 },
    pageType: 'landing',
  },
  {
    id: 'comparison',
    label: 'Comparisons and alternatives',
    shortDescription: 'Neutral "X vs Y", alternatives and "best X for Y" pages.',
    keywordRules: '"X vs Y", "best X for Y", "X alternatives", "types of X", "X or Y" about options in this company\'s field.',
    pageRules:
      'A neutral comparison. The first outline section is a quick verdict. Include a comparison table (text only unless the numbers are verified statistics), pros and cons of each option, and a "Which one should you choose" section by situation. FAQs, then a CTA.',
    wordRange: { min: 1300, max: 2000 },
    pageType: 'comparison',
  },
  {
    id: 'glossary',
    label: 'Glossary and definitions',
    shortDescription: 'Short pages defining the industry terms customers look up.',
    keywordRules: 'Industry terms written as the question: "what is X", "X meaning", "X definition".',
    pageRules:
      'The FIRST outline section must open with a 1-2 sentence definition. Then the explanation, how it works, examples, and related terms (linked to other pages on the site where they exist), then FAQs.',
    wordRange: { min: 700, max: 1100 },
    pageType: 'article',
  },
  {
    id: 'mixed',
    label: 'Mixed (AI chooses)',
    shortDescription: 'A balanced mix; the AI picks the best type for each keyword.',
    keywordRules:
      'A balanced mix of the content types listed below that fit this company. Label EVERY keyword with the id of its type in "content_type".',
    pageRules: '',
    wordRange: null,
    pageType: null,
  },
];

const BY_ID = new Map(CONTENT_TYPES.map((t) => [t.id, t]));

// null for unknown or empty ids.
export function getContentType(id) {
  return BY_ID.get(String(id || '').trim().toLowerCase()) || null;
}

// The type a page is made with: null for no type, an unknown id, or a
// 'mixed' page whose type was never picked (then it is made as before).
export function pageContentType(id) {
  const type = getContentType(id);
  return type && type.id !== 'mixed' ? type : null;
}

// The types the AI may pick for a Mixed keyword (never 'mixed').
export const CONCRETE_TYPES = CONTENT_TYPES.filter((t) => t.id !== 'mixed');

// The popup's list (GET /api/pseo/bulk/content-types).
export function contentTypeOptions() {
  return CONTENT_TYPES.map(({ id, label, shortDescription }) => ({ id, label, shortDescription }));
}

// "- educational: Educational guides. <keywordRules>" for Mixed prompts.
export function describeConcreteTypes(field = 'keywordRules') {
  return CONCRETE_TYPES.map((t) => `- ${t.id}: ${t.label}. ${t[field]}`).join('\n');
}

// The block added to the planner prompt and the writer's shared prefix.
// '' for no type, so those prompts stay exactly as before.
export function pageRulesBlock(id) {
  const type = pageContentType(id);
  return type ? `\nContent type: ${type.label}. Follow these rules for this page's structure:\n${type.pageRules}\n` : '';
}
