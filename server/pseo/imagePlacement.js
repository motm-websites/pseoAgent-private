import { isReferencesHeading } from './sourceClassifier.js';

// Pure placement logic for generated page images, shared by the planner
// (pageImages.js) and every renderer. No I/O.
//
// An image record (content.images[]) points at a section by its index in
// content.sections plus its heading (a guard against a stale index), and at
// a "safe point" inside that section: after the Nth complete top-level
// paragraph. Never inside a list, table, quote or another figure, never in
// the middle of a paragraph, never before the answer-first paragraph.

const FAQ_HEADING_RE = /frequently asked questions|^faqs?$/i;
const CONTAINER_TAGS = new Set(['ul', 'ol', 'li', 'table', 'blockquote', 'figure', 'details', 'pre', 'dl']);

// Same rule the renderers use to drop FAQ/References sections (those are
// rendered from content.faq / content.references instead).
export function isBodySection(section) {
  return !FAQ_HEADING_RE.test((section?.heading || '').trim()) && !isReferencesHeading(section?.heading);
}

// Character offsets just after each top-level </p> in a section's HTML.
export function safeInsertionPoints(html) {
  const points = [];
  let depth = 0;
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>/g;
  let m;
  while ((m = tagRe.exec(html || ''))) {
    const [full, closing, rawName, selfClosing] = m;
    const name = rawName.toLowerCase();
    if (CONTAINER_TAGS.has(name) && !selfClosing) depth = Math.max(0, depth + (closing ? -1 : 1));
    else if (name === 'p' && closing && depth === 0) points.push(m.index + full.length);
  }
  return points;
}

// The first paragraph of the first body section is the answer-first lead.
function minParagraphFor(sectionIndex, firstBodyIndex) {
  return sectionIndex === firstBodyIndex ? 2 : 1;
}

// Every section the planner may choose, with its usable paragraph range.
export function placementCandidates(sections) {
  const list = Array.isArray(sections) ? sections : [];
  const firstBodyIndex = list.findIndex(isBodySection);
  const out = [];
  list.forEach((section, index) => {
    if (!isBodySection(section)) return;
    const points = safeInsertionPoints(section?.bodyHtml).length;
    const minParagraph = minParagraphFor(index, firstBodyIndex);
    if (points >= minParagraph) out.push({ sectionIndex: index, heading: section?.heading || '', level: section?.level || 'h2', paragraphs: points, minParagraph });
  });
  return out;
}

function isValidSlot(slot, candidates) {
  const c = candidates.find((x) => x.sectionIndex === slot?.sectionIndex);
  return Boolean(c) && Number.isInteger(slot.afterParagraph) && slot.afterParagraph >= c.minParagraph && slot.afterParagraph <= c.paragraphs;
}

// Deterministic spread: one image near the middle of the article, two at
// roughly one third and two thirds, each after its section's opening
// paragraph (or the paragraph after the answer-first lead).
export function fallbackSlots(sections, count) {
  const candidates = placementCandidates(sections);
  const chosen = [];
  for (let i = 0; i < count && candidates.length; i++) {
    const target = Math.min(candidates.length - 1, Math.floor(((i + 1) * candidates.length) / (count + 1)));
    const order = candidates.map((c, k) => ({ c, d: Math.abs(k - target) })).sort((a, b) => a.d - b.d).map((x) => x.c);
    const pick = order.find((c) => !chosen.some((s) => Math.abs(s.sectionIndex - c.sectionIndex) < 2)) || order.find((c) => !chosen.some((s) => s.sectionIndex === c.sectionIndex));
    if (!pick) break;
    chosen.push({ sectionIndex: pick.sectionIndex, sectionHeading: pick.heading, afterParagraph: pick.minParagraph });
  }
  return chosen.sort((a, b) => a.sectionIndex - b.sectionIndex);
}

// Keeps the planner's valid, distinct, non-adjacent slots (in its order) and
// tops up from fallbackSlots() so exactly `count` slots come back whenever
// the article has room for them. Returns [{ sectionIndex, sectionHeading,
// afterParagraph, fromPlanner, plan }] where `plan` is the planner item.
export function resolveSlots(sections, plannerItems, count) {
  const candidates = placementCandidates(sections);
  const slots = [];
  const conflicts = (s) => slots.some((x) => x.sectionIndex === s.sectionIndex || Math.abs(x.sectionIndex - s.sectionIndex) < 2);
  for (const item of Array.isArray(plannerItems) ? plannerItems : []) {
    if (slots.length >= count) break;
    const slot = { sectionIndex: item?.sectionIndex, afterParagraph: item?.afterParagraph };
    if (!isValidSlot(slot, candidates) || conflicts(slot)) continue;
    slots.push({ ...slot, sectionHeading: sections[slot.sectionIndex].heading || '', fromPlanner: true, plan: item });
  }
  // Top up: the even spread first, then any other section; non-adjacent
  // sections preferred, distinct sections required.
  const pool = [
    ...fallbackSlots(sections, count),
    ...candidates.map((c) => ({ sectionIndex: c.sectionIndex, sectionHeading: c.heading, afterParagraph: c.minParagraph })),
  ];
  for (const strict of [true, false]) {
    for (const f of pool) {
      if (slots.length >= count) break;
      if (slots.some((x) => x.sectionIndex === f.sectionIndex) || (strict && conflicts(f))) continue;
      slots.push({ ...f, fromPlanner: false, plan: null });
    }
  }
  // Still short (more images requested than sections can take): a second
  // image in the same section, at a paragraph at least 2 away from the
  // first, longest sections first. Never two images at the same point.
  if (slots.length < count) {
    const bySize = [...candidates].sort((a, b) => b.paragraphs - a.paragraphs);
    for (const c of bySize) {
      for (let p = c.paragraphs; p >= c.minParagraph && slots.length < count; p--) {
        const sameSection = slots.filter((x) => x.sectionIndex === c.sectionIndex);
        if (sameSection.some((x) => Math.abs(x.afterParagraph - p) < 2)) continue;
        slots.push({ sectionIndex: c.sectionIndex, sectionHeading: c.heading, afterParagraph: p, fromPlanner: false, plan: null });
      }
      if (slots.length >= count) break;
    }
  }
  return slots.sort((a, b) => a.sectionIndex - b.sectionIndex || a.afterParagraph - b.afterParagraph);
}

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isSafeImageUrl(url) {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

// Pre-built figures (stat charts, statCharts.js) placed through this same
// hook. Only items registered here in memory at render time are trusted —
// a `figureHtml` that arrives from saved/edited content JSON is never used.
const trustedFigures = new WeakSet();
export function trustFigure(item) {
  trustedFigures.add(item);
  return item;
}

// Only fields we generated ourselves are used; nothing from the LLM is ever
// inserted as markup (alt is escaped text).
export function buildFigureHtml(image) {
  if (image && trustedFigures.has(image)) return image.figureHtml || '';
  if (!isSafeImageUrl(image?.url) || !image?.alt) return '';
  const size = Number.isInteger(image.width) && Number.isInteger(image.height) ? ` width="${image.width}" height="${image.height}"` : '';
  return `<figure class="pseo-figure" style="margin:2rem 0;"><img src="${escapeAttr(image.url)}" alt="${escapeAttr(image.alt)}"${size} loading="lazy" decoding="async" style="display:block;width:100%;height:auto;border-radius:8px;" /></figure>`;
}

// Returns a copy of `sections` with each usable image inserted at its safe
// point. Called by the renderers on content.sections BEFORE their own
// FAQ/References filtering, so indexes match what the planner saw. An image
// whose section/paragraph no longer exists is skipped (never a broken tag).
export function placeImagesInSections(sections, images) {
  const list = Array.isArray(sections) ? sections : [];
  const usable = (Array.isArray(images) ? images : []).filter((img) => buildFigureHtml(img));
  if (!usable.length || !list.length) return list;
  const bySection = new Map();
  for (const img of usable) {
    let index = img.sectionIndex;
    if (!Number.isInteger(index) || list[index]?.heading !== img.sectionHeading) index = list.findIndex((s) => s?.heading && s.heading === img.sectionHeading);
    if (index < 0) continue;
    const firstBodyIndex = list.findIndex(isBodySection);
    if (!isBodySection(list[index]) || img.afterParagraph < minParagraphFor(index, firstBodyIndex)) continue;
    if (!bySection.has(index)) bySection.set(index, []);
    bySection.get(index).push(img);
  }
  return list.map((section, index) => {
    const imgs = bySection.get(index);
    if (!imgs) return section;
    let html = section.bodyHtml || '';
    const points = safeInsertionPoints(html);
    // Insert from the end so earlier offsets stay valid.
    for (const img of [...imgs].sort((a, b) => b.afterParagraph - a.afterParagraph)) {
      const at = points[img.afterParagraph - 1];
      if (at === undefined) continue;
      html = html.slice(0, at) + buildFigureHtml(img) + html.slice(at);
    }
    return { ...section, bodyHtml: html };
  });
}
