import { validateWordCountTarget } from './wordCountTarget.js';

// Per-project content presentation preferences (lpb_projects.content_preferences,
// jsonb, nullable). Same contract as wordCountTarget.js: absent/null/"default"
// means "keep the existing production behavior" for that setting; an explicit
// value is validated strictly and rejected (never clamped) when malformed.
//
// Shape (every key optional):
//   {
//     images: { mode: 'default' | 'none' | 'custom', count?: 1..4 },
//     toc:    { placement: 'default' | 'left' | 'right' },
//     cta:    { placement: 'default' | 'end' | 'floating' | 'below-toc',
//               mode: 'default' | 'standard' | 'interactive' },
//     wordCountTarget: { min, max } | null      // wordCountTarget.js rules
//     stats:  true                              // "Data-backed statistics & charts"; false/absent = off
//     graphs: true                              // "Graphs & charts" (also runs the stats research); false/absent = off
//   }
// 'below-toc' = a sticky CTA card under the sidebar TOC PLUS the end-of-article
// CTA; it needs toc 'left' or 'right' (rejected on save otherwise).
// Older stored values ({ images: { mode: 'none', count: 0 } } /
// { images: { mode: 'custom', count: 1|2 } }) remain valid. Two retired
// options are only accepted when READING stored values (never when saving):
//   toc 'none'     → default (the renderer's existing TOC behavior)
//   cta 'sidebar'  → 'end'   (the sidebar is reserved for the TOC)

export const MAX_PAGE_IMAGES = 4;
export const TOC_PLACEMENTS = ['default', 'left', 'right'];
export const CTA_PLACEMENTS = ['default', 'end', 'floating', 'below-toc'];
const LEGACY_TOC = { none: 'default' };
const LEGACY_CTA_PLACEMENT = { sidebar: 'end' };
export const CTA_MODES = ['default', 'standard', 'interactive'];
const TOP_LEVEL_KEYS = ['images', 'toc', 'cta', 'wordCountTarget', 'stats', 'graphs'];

function onlyKeys(obj, allowed, label) {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  return extra.length ? `${label} has unknown field(s): ${extra.join(', ')}` : null;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateImages(images) {
  if (!isPlainObject(images)) return { error: 'images must be an object' };
  const extra = onlyKeys(images, ['mode', 'count'], 'images');
  if (extra) return { error: extra };
  const { mode, count } = images;
  if (mode === 'default') {
    if (count !== undefined && count !== null) return { error: 'images.count must be omitted when images.mode is "default"' };
    return { value: null };
  }
  if (!Number.isInteger(count)) return { error: 'images.count must be an integer' };
  if (mode === 'none') {
    if (count !== 0) return { error: 'images.count must be 0 when images.mode is "none"' };
    return { value: { mode: 'none', count: 0 } };
  }
  if (mode === 'custom') {
    if (count < 1 || count > MAX_PAGE_IMAGES) return { error: `images.count must be between 1 and ${MAX_PAGE_IMAGES} when images.mode is "custom"` };
    return { value: { mode: 'custom', count } };
  }
  return { error: 'images.mode must be "default", "none" or "custom"' };
}

function validateChoice(obj, label, key, allowed, legacy = null) {
  if (!isPlainObject(obj)) return { error: `${label} must be an object` };
  const raw = obj[key] ?? 'default';
  const value = legacy && Object.prototype.hasOwnProperty.call(legacy, raw) ? legacy[raw] : raw;
  if (!allowed.includes(value)) return { error: `${label}.${key} must be one of: ${allowed.join(', ')}` };
  return { value };
}

// Returns { valid, value } where value is the normalized object with every
// "default" dropped (null when nothing explicit remains), or { valid:false, error }.
// `allowLegacy` maps retired options (stored values only — see above).
export function validateContentPreferences(input, { allowLegacy = false } = {}) {
  if (input === undefined || input === null) return { valid: true, value: null };
  if (!isPlainObject(input)) return { valid: false, error: 'must be an object' };
  const extra = onlyKeys(input, TOP_LEVEL_KEYS, 'contentPreferences');
  if (extra) return { valid: false, error: extra };
  const out = {};

  if (input.images !== undefined && input.images !== null) {
    const r = validateImages(input.images);
    if (r.error) return { valid: false, error: r.error };
    if (r.value) out.images = r.value;
  }
  if (input.toc !== undefined && input.toc !== null) {
    const bad = onlyKeys(input.toc, ['placement'], 'toc');
    if (isPlainObject(input.toc) && bad) return { valid: false, error: bad };
    const r = validateChoice(input.toc, 'toc', 'placement', TOC_PLACEMENTS, allowLegacy ? LEGACY_TOC : null);
    if (r.error) return { valid: false, error: r.error };
    if (r.value !== 'default') out.toc = { placement: r.value };
  }
  if (input.cta !== undefined && input.cta !== null) {
    const bad = isPlainObject(input.cta) && onlyKeys(input.cta, ['placement', 'mode'], 'cta');
    if (bad) return { valid: false, error: bad };
    const p = validateChoice(input.cta, 'cta', 'placement', CTA_PLACEMENTS, allowLegacy ? LEGACY_CTA_PLACEMENT : null);
    if (p.error) return { valid: false, error: p.error };
    const m = validateChoice(input.cta, 'cta', 'mode', CTA_MODES);
    if (m.error) return { valid: false, error: m.error };
    const cta = {};
    if (p.value !== 'default') cta.placement = p.value;
    if (m.value !== 'default') cta.mode = m.value;
    if (Object.keys(cta).length) out.cta = cta;
  }
  if (!allowLegacy && out.cta?.placement === 'below-toc' && !['left', 'right'].includes(out.toc?.placement)) {
    return { valid: false, error: 'cta.placement "below-toc" needs a left or right sidebar TOC' };
  }
  if (input.wordCountTarget !== undefined && input.wordCountTarget !== null) {
    const r = validateWordCountTarget(input.wordCountTarget);
    if (!r.valid) return { valid: false, error: `wordCountTarget: ${r.error}` };
    out.wordCountTarget = r.value ?? input.wordCountTarget;
  }
  if (input.stats !== undefined && input.stats !== null) {
    if (typeof input.stats !== 'boolean') return { valid: false, error: 'stats must be true or false' };
    if (input.stats) out.stats = true; // false = the default (off), so it is not stored
  }
  if (input.graphs !== undefined && input.graphs !== null) {
    if (typeof input.graphs !== 'boolean') return { valid: false, error: 'graphs must be true or false' };
    if (input.graphs) out.graphs = true;
  }
  return { valid: true, value: Object.keys(out).length ? out : null };
}

// ---- Data-backed statistics & charts (server/pseo/pageStats.js) ----
//
// The one gate every part uses (generation, credits, the preferences API):
// the server's master switch PSEO_STATS_ENABLED=true, AND the project is on
// the OpenAI provider (web search is OpenAI-only). The project's own
// `stats: true` preference is checked on top, by statsRequested().
function projectProvider(project) {
  return project?.ai_provider || (process.env.AI_PROVIDER === 'claude' ? 'claude' : 'openai');
}

// `hidden`: the option isn't shown at all (master switch off). A Claude
// project still sees it, greyed out, with the reason.
export function statsCapability(project) {
  if (process.env.PSEO_STATS_ENABLED !== 'true') return { available: false, hidden: true, reason: 'Not enabled on this server.' };
  if (projectProvider(project) !== 'openai') return { available: false, hidden: false, reason: 'Available with OpenAI only.' };
  return { available: true, hidden: false, reason: null };
}

// True only when the project asked for stats AND they can run for it.
export function statsRequested(project) {
  return readContentPreferences(project)?.stats === true && statsCapability(project).available;
}

// ---- Graphs & charts (server/pseo/statCharts.js) ----
// Graphs need real numbers, so they run on the same verified stats research
// and have the same gate (master switch + OpenAI).
export function graphsCapability(project) {
  return statsCapability(project);
}

// True only when the project asked for graphs AND they can run for it.
export function graphsRequested(project) {
  return readContentPreferences(project)?.graphs === true && graphsCapability(project).available;
}

// The stats research runs for either option: stats on their own, or graphs
// (which are drawn only from verified numbers).
export function statsResearchRequested(project) {
  return statsRequested(project) || graphsRequested(project);
}

// Stored value → normalized object (or null). A stored value that no longer
// validates is treated as unset rather than breaking generation.
export function readContentPreferences(project) {
  const r = validateContentPreferences(project?.content_preferences ?? null, { allowLegacy: true });
  return r.valid ? r.value : null;
}

// How many images a page of this project should have, or null when the
// project never chose (default behavior: no images).
export function resolveImageCount(project) {
  const prefs = readContentPreferences(project);
  return prefs?.images ? prefs.images.count : null;
}

// ---- Publishing-method capability rules (enforced server-side) ----
//
// `method` is the project's authoritative publishing method — the verified
// DEPLOYMENT target's method when one is connected, else the verified
// SOURCE target's ('github'). WordPress only controls the post body inside
// the theme: the sidebar TOC is rendered with a self-contained,
// hardened layout (pageLayout.js), but a viewport-fixed floating CTA is not
// reliable inside theme wrappers (and conflicts with site-wide floating
// buttons), so it is blocked there. Every other method supports everything.
export function presentationCapabilities(method) {
  const wordpress = method === 'wordpress';
  return {
    method: method || null,
    toc: { default: true, left: true, right: true },
    ctaPlacement: { default: true, end: true, floating: !wordpress, 'below-toc': true },
    ctaMode: { default: true, standard: true, interactive: true },
    reasons: wordpress ? { floating: 'WordPress themes control fixed positioning around the post body, so a floating CTA is not reliable there. Use the end-of-article placement.' } : {},
  };
}

// What the preferences page may offer for this project: the publishing
// method's presentation options plus whether data-backed stats can run.
export function projectCapabilities(method, project) {
  return { ...presentationCapabilities(method), stats: statsCapability(project), graphs: graphsCapability(project) };
}

// Returns null when every explicit choice is supported by `method`, else a
// user-facing error naming the unsupported option.
// `project` (optional): also checks the data-backed stats option can run.
export function checkPreferencesSupported(prefs, method, project = null) {
  if (!prefs) return null;
  if (prefs.stats && project) {
    const stats = statsCapability(project);
    if (!stats.available) return `Data-backed statistics & charts: ${stats.reason}`;
  }
  if (prefs.graphs && project) {
    const graphs = graphsCapability(project);
    if (!graphs.available) return `Graphs & charts: ${graphs.reason}`;
  }
  const caps = presentationCapabilities(method);
  if (prefs.toc && !caps.toc[prefs.toc.placement]) return `TOC placement "${prefs.toc.placement}" is not supported for ${method}.`;
  if (prefs.cta?.placement && !caps.ctaPlacement[prefs.cta.placement]) {
    return caps.reasons[prefs.cta.placement] || `CTA placement "${prefs.cta.placement}" is not supported for ${method}.`;
  }
  return null;
}
