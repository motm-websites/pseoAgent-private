import { readContentPreferences, statsRequested, graphsRequested } from '../pseo/contentPreferences.js';
import { renderedChartCount } from '../pseo/statCharts.js';

// How many credits a page costs — pure, no I/O. The single source of truth
// used by the server (reserve/use) and the cost previews the UI asks for.
//
// A page's components come from the project's saved Content Preferences
// (never from the browser):
//   content          always (includes the free standard CTA box at the end)
//   toc              table of contents in a left/right sidebar
//   sticky_cta       sticky side CTA ("floating" or "below-toc")
//   interactive_cta  interactive question-style CTA
//   image            per image, at most MAX_BILLED_IMAGES for now
//   stats            data-backed statistics & charts — only when they can run
//                    (contentPreferences.js statsRequested()), and charged only
//                    if MIN_BILLED_STATS verified stats are actually cited
//   graphs           graphs & charts — only when they can run
//                    (contentPreferences.js graphsRequested()), and charged
//                    only if at least one chart is actually on the page
// Credits per component are admin settings (lpb_credit_settings).

export const DEFAULT_COMPONENT_CREDITS = { content: 10, toc: 2, sticky_cta: 2, interactive_cta: 5, image: 5, stats: 3, graphs: 2 };
export const MIN_BILLED_STATS = 2;
export const DEFAULT_SECTION_REWRITE_CREDITS = 5;
export const MAX_BILLED_IMAGES = 2;

const LABELS = {
  content: 'Content',
  toc: 'Table of contents',
  sticky_cta: 'Sticky CTA',
  interactive_cta: 'Interactive CTA',
  stats: 'Data-backed stats',
  graphs: 'Graphs & charts',
  image1: 'Image 1',
  image2: 'Image 2',
};

function creditValue(componentCredits, key) {
  const v = Number(componentCredits?.[key]);
  return Number.isInteger(v) && v >= 0 ? v : DEFAULT_COMPONENT_CREDITS[key];
}

// The billable components a project's pages are generated with.
export function pageComponents(project) {
  const prefs = readContentPreferences(project) || {};
  const images = prefs.images?.mode === 'custom' && Number.isInteger(prefs.images.count) ? Math.min(prefs.images.count, MAX_BILLED_IMAGES) : 0;
  return {
    toc: prefs.toc?.placement === 'left' || prefs.toc?.placement === 'right',
    sticky_cta: prefs.cta?.placement === 'floating' || prefs.cta?.placement === 'below-toc',
    interactive_cta: prefs.cta?.mode === 'interactive',
    stats: statsRequested(project),
    graphs: graphsRequested(project),
    images,
  };
}

// { total, breakdown: [{ component, label, credits }] } for a set of
// components (a page type preset or pageComponents()).
export function creditsForComponents(components, componentCredits = DEFAULT_COMPONENT_CREDITS) {
  const breakdown = [{ component: 'content', label: LABELS.content, credits: creditValue(componentCredits, 'content') }];
  for (const key of ['toc', 'sticky_cta', 'interactive_cta', 'stats', 'graphs']) {
    if (components?.[key]) breakdown.push({ component: key, label: LABELS[key], credits: creditValue(componentCredits, key) });
  }
  const images = Math.min(Math.max(Number(components?.images) || 0, 0), MAX_BILLED_IMAGES);
  for (let i = 1; i <= images; i++) breakdown.push({ component: `image${i}`, label: LABELS[`image${i}`], credits: creditValue(componentCredits, 'image') });
  return { total: breakdown.reduce((t, b) => t + b.credits, 0), breakdown };
}

export function pageCredits(project, componentCredits) {
  return creditsForComponents(pageComponents(project), componentCredits);
}

// How many of the page's verified stats (content.stats) are actually cited
// ([S1]..[Sn]) in the text a reader sees.
export function citedStatsCount(content) {
  const ids = new Set((Array.isArray(content?.stats) ? content.stats : []).map((s) => String(s?.id).toLowerCase()));
  const text = JSON.stringify([content?.answerFirst, content?.sections, content?.faq, content?.conclusion]);
  const cited = new Set([...text.matchAll(/\[S(\d{1,2})\]/gi)].map((m) => `s${Number(m[1])}`).filter((id) => ids.has(id)));
  return cited.size;
}

// What was actually delivered, for the final charge: an image, an
// interactive CTA or data-backed stats that were requested but not produced
// are not charged. Never more than what was reserved.
export function deliveredComponents(requested, content) {
  const madeImages = Array.isArray(content?.images) ? content.images.length : 0;
  const questions = content?.cta?.interactive?.questions;
  return {
    ...requested,
    interactive_cta: Boolean(requested?.interactive_cta && Array.isArray(questions) && questions.length),
    stats: Boolean(requested?.stats && citedStatsCount(content) >= MIN_BILLED_STATS),
    graphs: Boolean(requested?.graphs && renderedChartCount(content) > 0),
    images: Math.min(Number(requested?.images) || 0, madeImages),
  };
}

// Credits in a pack: ₹ paid ÷ ₹ per credit (internal), plus bonus credits.
export function packCredits(pack, rupeesPerCredit) {
  const rate = Number(rupeesPerCredit) > 0 ? Number(rupeesPerCredit) : 10;
  return Math.floor(Number(pack?.price_inr || 0) / rate) + (Number(pack?.bonus_credits) || 0);
}
