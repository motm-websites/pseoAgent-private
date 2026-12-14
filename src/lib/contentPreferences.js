// Content Preferences page — pure helpers (no React), shared by
// pages/PseoAgentPreferences.jsx and pages/PseoAgentReview.jsx, and tested
// directly (contentPreferences.test.js). The backend
// (server/pseo/contentPreferences.js) re-validates everything and enforces
// publishing-method support independently; this only shapes the UI.

// ---- Word count (moved here unchanged from PseoAgentSetup.jsx) ----
// Mirrors server/pseo/wordCountTarget.js's ABSOLUTE_MAX_WORDS.
export const WORD_COUNT_ABSOLUTE_MAX = 4000;
export const WORD_COUNT_OPTIONS = [
  { value: '800-1200', label: '800–1,200' },
  { value: '1200-1800', label: '1,200–1,800' },
  { value: '1800-2500', label: '1,800–2,500' },
  { value: 'custom', label: 'Custom range' },
];
const WORD_COUNT_PRESET_RANGES = {
  '800-1200': { min: 800, max: 1200 },
  '1200-1800': { min: 1200, max: 1800 },
  '1800-2500': { min: 1800, max: 2500 },
};

// No selection = PSEO Agent's default behavior (never an error).
export function resolveWordCountSelection(option, customMin, customMax) {
  if (!option) return { value: null, error: null };
  const preset = WORD_COUNT_PRESET_RANGES[option];
  if (preset) return { value: preset, error: null };

  if (customMin === '' || customMax === '') {
    return { value: null, error: 'Enter both a minimum and a maximum word count.' };
  }
  const min = Number(customMin);
  const max = Number(customMax);
  if (!Number.isInteger(min) || !Number.isInteger(max)) {
    return { value: null, error: 'Minimum and maximum must be whole numbers (no decimals).' };
  }
  if (min <= 0 || max <= 0) return { value: null, error: 'Minimum and maximum must be positive.' };
  if (min < 100) return { value: null, error: 'Minimum word count must be at least 100.' };
  if (min > max) return { value: null, error: 'Minimum cannot be greater than maximum.' };
  if (min === max) return { value: null, error: 'Minimum and maximum must differ — choose a real range, not an exact word count.' };
  if (max > WORD_COUNT_ABSOLUTE_MAX) {
    return { value: null, error: `Maximum cannot exceed ${WORD_COUNT_ABSOLUTE_MAX.toLocaleString()} words.` };
  }
  return { value: { min, max }, error: null };
}

// Saved { min, max } → the selector's state (to restore the page).
export function wordCountStateFromTarget(target) {
  if (!target || !Number.isInteger(target.min) || !Number.isInteger(target.max)) return { option: null, customMin: '', customMax: '' };
  const preset = Object.entries(WORD_COUNT_PRESET_RANGES).find(([, r]) => r.min === target.min && r.max === target.max);
  if (preset) return { option: preset[0], customMin: '', customMax: '' };
  return { option: 'custom', customMin: String(target.min), customMax: String(target.max) };
}

// ---- Options ----
export const IMAGE_MODE_OPTIONS = [
  { value: 'default', label: 'Default' },
  { value: 'none', label: 'No images' },
  { value: 'custom', label: 'Add images' },
];
// 1–2 images for now (credits are set up for Image 1 and Image 2 only).
export const IMAGE_COUNT_OPTIONS = [1, 2].map((n) => ({ value: n, label: String(n) }));
export const TOC_OPTIONS = [
  { value: 'default', label: 'Default' },
  { value: 'left', label: 'Left sidebar' },
  { value: 'right', label: 'Right sidebar' },
];
export const CTA_PLACEMENT_OPTIONS = [
  { value: 'default', label: 'Default' },
  { value: 'end', label: 'End of article' },
  { value: 'floating', label: 'Sticky floating CTA' },
  { value: 'below-toc', label: 'Below TOC (sticky) + end' },
];
// Credits shown on each option, from the server's credit values
// (server/routes/credits.js /estimate → componentCredits). The standard CTA
// box at the end of the article is part of Content, so it is free. Same
// rules as server/billing/creditRules.js.
export function optionsWithCredits(options, group, componentCredits) {
  if (!componentCredits) return options;
  const extra = (value) => {
    if (group === 'toc') return value === 'left' || value === 'right' ? componentCredits.toc : null;
    if (group === 'ctaPlacement') return value === 'floating' || value === 'below-toc' ? componentCredits.sticky_cta : value === 'end' ? 0 : null;
    if (group === 'ctaMode') return value === 'interactive' ? componentCredits.interactive_cta : null;
    if (group === 'imageCount') return Number(value) * componentCredits.image;
    if (group === 'stats') return value === 'on' ? componentCredits.stats : null;
    if (group === 'graphs') return value === 'on' ? componentCredits.graphs : null;
    return null;
  };
  return options.map((o) => {
    const c = extra(o.value);
    if (c == null) return o;
    return { ...o, label: `${o.label} · ${c === 0 ? 'free' : `+${c} credits`}` };
  });
}

export const BELOW_TOC_NEEDS_SIDEBAR = 'Choose a Left or Right sidebar TOC to place the CTA below it.';
export const CTA_MODE_OPTIONS = [
  { value: 'standard', label: 'Standard CTA' },
  { value: 'interactive', label: 'Interactive AI CTA' },
];
// Data-backed statistics & charts (server: contentPreferences.js stats option).
export const STATS_TITLE = 'Data-backed statistics & charts';
export const STATS_DESCRIPTION = 'Adds verified stats from government data and news, with source links and simple charts.';
export const STATS_OPTIONS = [
  { value: 'off', label: 'Off' },
  { value: 'on', label: 'On' },
];

// The whole option is hidden unless the server has stats switched on
// (PSEO_STATS_ENABLED); the server says so via capabilities.stats.hidden.
export function showStatsOption(capabilities) {
  return Boolean(capabilities?.stats) && !capabilities.stats.hidden;
}

// "On" is disabled (with the server's reason) when stats can't run for this
// project, e.g. "Available with OpenAI only."
export function statsOptions(capabilities) {
  const stats = capabilities?.stats;
  if (!stats || stats.available) return STATS_OPTIONS;
  return STATS_OPTIONS.map((o) => (o.value === 'on' ? { ...o, disabled: true, title: stats.reason } : o));
}

// Graphs & charts (server: contentPreferences.js graphs option). Graphs are
// drawn only from verified numbers, so they run the same stats research.
export const GRAPHS_TITLE = 'Graphs & charts';
export const GRAPHS_DESCRIPTION = 'Adds up to 3 charts (trends over years and comparisons) drawn from verified public data, each with its source. Turns on the verified stats research too, because charts only use real, checked numbers.';
export const GRAPHS_OPTIONS = STATS_OPTIONS;

export function showGraphsOption(capabilities) {
  return Boolean(capabilities?.graphs) && !capabilities.graphs.hidden;
}

export function graphsOptions(capabilities) {
  const graphs = capabilities?.graphs;
  if (!graphs || graphs.available) return GRAPHS_OPTIONS;
  return GRAPHS_OPTIONS.map((o) => (o.value === 'on' ? { ...o, disabled: true, title: graphs.reason } : o));
}

// Shown under the cost when the stats or graphs component is priced in.
export function statsChargeNote(credits) {
  const has = (c) => credits?.breakdown?.some((b) => b.component === c);
  const notes = [];
  if (has('stats')) notes.push(`Data-backed stats are only charged on pages that cite at least ${credits.minBilledStats || 2} verified statistics.`);
  if (has('graphs')) notes.push('Graphs are only charged on pages where at least one chart is drawn.');
  return notes.length ? notes.join(' ') : null;
}

export const TOC_WARNING =
  "TOC placement depends on your website's existing CSS, responsive layout and configuration. If the selected placement doesn't match your expectations, we recommend using Default or adjusting your site's layout configuration.";

export const DEFAULT_FORM = {
  imageMode: 'default',
  imageCount: 1,
  toc: 'default',
  ctaPlacement: 'default',
  ctaMode: 'standard',
  wordCountOption: null,
  customMinWords: '',
  customMaxWords: '',
  stats: 'off',
  graphs: 'off',
};

// Saved preferences (GET /content-preferences) → form state.
export function formFromPreferences(prefs) {
  const wc = wordCountStateFromTarget(prefs?.wordCountTarget);
  return {
    ...DEFAULT_FORM,
    imageMode: prefs?.images?.mode === 'none' ? 'none' : prefs?.images?.mode === 'custom' ? 'custom' : 'default',
    imageCount: prefs?.images?.mode === 'custom' && Number.isInteger(prefs.images.count) ? prefs.images.count : 1,
    // Retired options saved by older versions: No TOC → Default (the site's
    // existing behavior), sidebar CTA → end of article. Same mapping as the
    // backend (server/pseo/contentPreferences.js).
    toc: ['left', 'right'].includes(prefs?.toc?.placement) ? prefs.toc.placement : 'default',
    ctaPlacement: prefs?.cta?.placement === 'sidebar' ? 'end' : ['end', 'floating', 'below-toc'].includes(prefs?.cta?.placement) ? prefs.cta.placement : 'default',
    ctaMode: prefs?.cta?.mode === 'interactive' ? 'interactive' : 'standard',
    wordCountOption: wc.option,
    customMinWords: wc.customMin,
    customMaxWords: wc.customMax,
    stats: prefs?.stats === true ? 'on' : 'off',
    graphs: prefs?.graphs === true ? 'on' : 'off',
  };
}

// Disabled reason for an option under the project's capabilities, or null.
export function unsupportedReason(capabilities, group, value) {
  const table = group === 'toc' ? capabilities?.toc : group === 'ctaPlacement' ? capabilities?.ctaPlacement : null;
  if (!table || table[value] !== false) return null;
  return capabilities?.reasons?.[value] || 'Not supported for this publishing method.';
}

// Form state → { value, error } where value is the PUT body's
// contentPreferences (defaults omitted so they keep existing behavior).
export function buildContentPreferences(form, capabilities) {
  const wc = resolveWordCountSelection(form.wordCountOption, form.customMinWords, form.customMaxWords);
  if (form.wordCountOption && wc.error) return { value: null, error: wc.error, field: 'wordCount' };
  for (const [group, value] of [['toc', form.toc], ['ctaPlacement', form.ctaPlacement]]) {
    const reason = unsupportedReason(capabilities, group, value);
    if (reason) return { value: null, error: reason, field: group };
  }
  if (form.ctaPlacement === 'below-toc' && !['left', 'right'].includes(form.toc)) return { value: null, error: BELOW_TOC_NEEDS_SIDEBAR, field: 'ctaPlacement' };
  const out = {};
  if (form.imageMode === 'none') out.images = { mode: 'none', count: 0 };
  if (form.imageMode === 'custom') {
    if (![1, 2, 3, 4].includes(form.imageCount)) return { value: null, error: 'Choose 1, 2, 3 or 4 images.', field: 'images' };
    out.images = { mode: 'custom', count: form.imageCount };
  }
  if (form.toc !== 'default') out.toc = { placement: form.toc };
  const cta = {};
  if (form.ctaPlacement !== 'default') cta.placement = form.ctaPlacement;
  if (form.ctaMode === 'interactive') cta.mode = 'interactive';
  if (Object.keys(cta).length) out.cta = cta;
  if (wc.value) out.wordCountTarget = wc.value;
  if (form.stats === 'on') {
    if (capabilities?.stats && !capabilities.stats.available) return { value: null, error: capabilities.stats.reason, field: 'stats' };
    out.stats = true;
  }
  if (form.graphs === 'on') {
    if (capabilities?.graphs && !capabilities.graphs.available) return { value: null, error: capabilities.graphs.reason, field: 'graphs' };
    out.graphs = true;
  }
  return { value: Object.keys(out).length ? out : null, error: null };
}

// ---- Keyword selection kept across back/forward navigation ----
export function selectionStorageKey(planId) {
  return `pseo:review-selection:${planId}`;
}

export function readSavedSelection(storage, planId, entryIds) {
  try {
    const raw = storage?.getItem(selectionStorageKey(planId));
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!Array.isArray(saved)) return null;
    const known = new Set(entryIds);
    return saved.filter((id) => known.has(id));
  } catch {
    return null;
  }
}

export function writeSavedSelection(storage, planId, ids) {
  try {
    storage?.setItem(selectionStorageKey(planId), JSON.stringify([...ids]));
  } catch {
    // storage unavailable — selection simply isn't remembered
  }
}
