import { parseReferenceUrl } from './sourceClassifier.js';
import { safeInsertionPoints, isBodySection, trustFigure } from './imagePlacement.js';

// Simple charts drawn from verified statistics (content.stats) only.
//
// content.charts holds SPECS, never markup and never numbers:
//   { id, kind: 'bars' | 'change', statIds, sectionIndex, sectionHeading, afterParagraph }
// Every value shown is read from content.stats again at render time, so a
// chart can never display a number that isn't a verified statistic.
//
//   bars   — 2..5 percentage stats cited in the body, one bar each
//   change — one percentage stat whose own source sentence says
//            "from X% to Y%" (Y = its value): a before/after pair
// At most 2 charts per page; none when nothing is genuinely comparable.

const MAX_CHARTS = 2;
const MAX_BARS = 5;
const PERCENT_RE = /(\d{1,3}(?:\.\d+)?)\s*(?:%|per\s?cent\b|percent\b)/i;
const FROM_TO_RE = /\bfrom\s+(\d{1,3}(?:\.\d+)?)\s*(?:%|per\s?cent\b|percent\b)[^.;]{0,60}?\bto\s+(\d{1,3}(?:\.\d+)?)\s*(?:%|per\s?cent\b|percent\b)/i;

// "57%" / "61.5 per cent" -> 57 / 61.5; anything else (counts, money,
// "Nearly 60%" is fine, "2.3 times" is not) -> null.
export function percentOf(value) {
  const m = String(value || '').match(PERCENT_RE);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 0 && n <= 100 ? n : null;
}

// { from, to } when the verified sentence describes a change ending at the
// stat's own value, else null.
export function changeOf(stat) {
  const to = percentOf(stat?.value);
  const m = String(stat?.sentence || '').match(FROM_TO_RE);
  if (to === null || !m || Number(m[2]) !== to) return null;
  const from = Number(m[1]);
  return from <= 100 ? { from, to } : null;
}

// The population a stat describes: the first meaningful word of its label,
// singular ("MSMEs with a website" / "Share of MSMEs using CRM" -> "msme").
const GENERIC_LEAD_WORDS = new Set(['share', 'percentage', 'percent', 'proportion', 'number', 'count', 'of', 'the', 'all', 'indian', 'india', 's']);
export function populationOf(label) {
  const words = String(label || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  const word = words.find((w) => !GENERIC_LEAD_WORDS.has(w));
  return word ? word.replace(/(?<=..)s$/, '') : null;
}

function sourceOf(stat) {
  return parseReferenceUrl(stat?.sourceUrl)?.url || null;
}

// Bars only compare like with like: the largest set (2+) of cited % stats
// that share one source page or one population; earliest-cited wins a tie.
function comparableGroup(cited) {
  const groups = new Map();
  for (const c of cited) {
    for (const key of [`source:${sourceOf(c.s)}`, `population:${populationOf(c.s.label)}`]) {
      if (key.endsWith(':null')) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
  }
  let best = [];
  for (const group of groups.values()) if (group.length > best.length) best = group;
  return best.length >= 2 ? best : [];
}

const markerRe = (id) => new RegExp(`\\[${id}\\]`, 'i');

// Where a stat is first cited in the body: { sectionIndex, offset } or null.
function firstCitation(sections, id) {
  for (let i = 0; i < sections.length; i++) {
    if (!isBodySection(sections[i])) continue;
    const at = String(sections[i]?.bodyHtml || '').search(markerRe(id));
    if (at >= 0) return { sectionIndex: i, offset: at };
  }
  return null;
}

// After the paragraph that holds the citation (never before the first
// allowed paragraph — same rule as images: 2nd paragraph in the first body
// section, 1st elsewhere). null when the section has no safe slot.
function slotFor(sections, sectionIndex, offset) {
  const points = safeInsertionPoints(sections[sectionIndex]?.bodyHtml);
  if (!points.length) return null;
  const firstBody = sections.findIndex(isBodySection);
  const min = sectionIndex === firstBody ? 2 : 1;
  let after = points.findIndex((p) => p > offset) + 1 || points.length;
  after = Math.max(after, min);
  return after <= points.length ? after : null;
}

export function buildChartSpecs({ stats, sections }) {
  const list = Array.isArray(sections) ? sections : [];
  const cited = (Array.isArray(stats) ? stats : [])
    .map((s) => ({ s, at: firstCitation(list, String(s.id).toLowerCase()) }))
    .filter(({ s, at }) => at && percentOf(s.value) !== null)
    .sort((a, b) => a.at.sectionIndex - b.at.sectionIndex || a.at.offset - b.at.offset);

  const specs = [];
  const place = (kind, group) => {
    // The section citing most of the group (earliest on a tie), after the
    // paragraph holding its first citation there.
    const counts = new Map();
    for (const g of group) counts.set(g.at.sectionIndex, (counts.get(g.at.sectionIndex) || 0) + 1);
    const sectionIndex = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
    const first = group.find((g) => g.at.sectionIndex === sectionIndex);
    const afterParagraph = slotFor(list, sectionIndex, first.at.offset);
    if (afterParagraph === null) return;
    specs.push({ id: `chart${specs.length + 1}`, kind, statIds: group.map((g) => String(g.s.id).toLowerCase()), sectionIndex, sectionHeading: list[sectionIndex]?.heading || '', afterParagraph });
  };

  const change = cited.find(({ s }) => changeOf(s));
  if (change) place('change', [change]);
  const bars = comparableGroup(cited.filter((c) => c !== change)).slice(0, MAX_BARS);
  if (bars.length >= 2 && specs.length < MAX_CHARTS) place('bars', bars);
  return specs;
}

// After a section rewrite (or any edit) the citations may have moved or
// gone: rebuild the specs from the stats still cited on the page.
export function refreshChartSpecs(content) {
  if (!content || !Array.isArray(content.stats)) return content;
  return { ...content, charts: buildChartSpecs({ stats: content.stats, sections: content.sections }) };
}

// ---- rendering (publish time) ----

function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const SR_ONLY = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;';
const BAR = '#334155';
const TRACK = '#e2e8f0';
const TEXT = '#1e293b';

// Spec + stats -> { title, rows: [{ label, value, display }], sources } or
// null when the spec no longer matches the page's verified stats.
export function resolveChart(spec, stats) {
  const byId = new Map((Array.isArray(stats) ? stats : []).map((s) => [String(s.id).toLowerCase(), s]));
  const used = (spec?.statIds || []).map((id) => byId.get(id)).filter(Boolean);
  const sources = [];
  for (const s of used) {
    const parsed = parseReferenceUrl(s.sourceUrl);
    if (parsed && !sources.some((x) => x.url === parsed.url)) sources.push(parsed);
  }
  if (!sources.length) return null;
  if (spec.kind === 'change') {
    const c = used.length === 1 ? changeOf(used[0]) : null;
    if (!c) return null;
    return { title: used[0].label, rows: [{ label: 'Before', value: c.from, display: `${c.from}%` }, { label: 'After', value: c.to, display: used[0].value }], sources };
  }
  const rows = used.map((s) => ({ label: s.label, value: percentOf(s.value), display: s.value })).filter((r) => r.value !== null);
  return rows.length >= 2 ? { title: 'Key figures at a glance', rows, sources } : null;
}

function captionHtml(sources) {
  const links = sources.map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(s.domain)}</a>`).join(', ');
  return `<figcaption style="font-size:0.85em;color:#64748b;margin-top:0.5rem;">${sources.length > 1 ? 'Sources' : 'Source'}: ${links}</figcaption>`;
}

function srTableHtml(chart) {
  const rows = chart.rows.map((r) => `<tr><th scope="row">${esc(r.label)}</th><td>${esc(r.display)}</td></tr>`).join('');
  return `<table style="${SR_ONLY}"><caption>${esc(chart.title)}</caption><thead><tr><th scope="col">Measure</th><th scope="col">Value</th></tr></thead><tbody>${rows}</tbody></table>`;
}

// Inline SVG: one row per bar — label on top, bar (scaled to 100%) below,
// value at the bar's end. Static HTML, React and Next.js.
export function renderChartSvg(spec, stats) {
  const chart = resolveChart(spec, stats);
  if (!chart) return '';
  const W = 640;
  const BAR_W = 520;
  const ROW = 54;
  const H = chart.rows.length * ROW + 8;
  const titleId = `pseo-${esc(spec.id)}-title`;
  const descId = `pseo-${esc(spec.id)}-desc`;
  const rows = chart.rows
    .map((r, i) => {
      const y = i * ROW + 18;
      const w = Math.max(2, Math.round((r.value / 100) * BAR_W));
      return `<text x="0" y="${y}" font-size="14" fill="${TEXT}">${esc(r.label)}</text>` +
        `<rect x="0" y="${y + 8}" width="${BAR_W}" height="18" rx="4" fill="${TRACK}"/>` +
        `<rect x="0" y="${y + 8}" width="${w}" height="18" rx="4" fill="${BAR}"/>` +
        `<text x="${BAR_W + 10}" y="${y + 22}" font-size="14" font-weight="600" fill="${TEXT}">${esc(r.display)}</text>`;
    })
    .join('');
  const desc = chart.rows.map((r) => `${r.label}: ${r.display}`).join('; ');
  return `<figure class="pseo-figure pseo-chart" style="margin:2rem 0;">` +
    `<div style="font-weight:600;margin:0 0 0.5rem;">${esc(chart.title)}</div>` +
    `<svg role="img" aria-labelledby="${titleId} ${descId}" viewBox="0 0 ${W} ${H}" width="100%" style="max-width:${W}px;height:auto;display:block;" xmlns="http://www.w3.org/2000/svg">` +
    `<title id="${titleId}">${esc(chart.title)}</title><desc id="${descId}">${esc(desc)}</desc>${rows}</svg>` +
    `${captionHtml(chart.sources)}${srTableHtml(chart)}</figure>`;
}

// WordPress: plain HTML/CSS bars (divs with width %) — WordPress strips
// <svg> for accounts without the unfiltered_html capability. Labels and
// values are real text, so no hidden table is needed.
export function renderChartHtml(spec, stats) {
  const chart = resolveChart(spec, stats);
  if (!chart) return '';
  const rows = chart.rows
    .map(
      (r) =>
        `<div style="margin:0 0 0.75rem;"><div style="font-size:0.95em;margin-bottom:0.25rem;">${esc(r.label)}</div>` +
        `<div style="display:flex;align-items:center;gap:0.6rem;"><div aria-hidden="true" style="flex:1;max-width:520px;background:${TRACK};border-radius:4px;height:18px;"><div style="width:${r.value}%;background:${BAR};border-radius:4px;height:18px;"></div></div>` +
        `<strong>${esc(r.display)}</strong></div></div>`
    )
    .join('');
  return `<figure class="pseo-figure pseo-chart" style="margin:2rem 0;" aria-label="${esc(chart.title)}">` +
    `<div style="font-weight:600;margin:0 0 0.75rem;">${esc(chart.title)}</div>${rows}${captionHtml(chart.sources)}</figure>`;
}

// content.charts -> placement items for placeImagesInSections() (the image
// hook): { sectionIndex, sectionHeading, afterParagraph, figureHtml }.
export function chartFigures(content, mode = 'svg') {
  if (!Array.isArray(content?.charts) || !Array.isArray(content?.stats)) return [];
  const render = mode === 'html' ? renderChartHtml : renderChartSvg;
  return content.charts
    .slice(0, MAX_CHARTS)
    .map((spec) => ({ sectionIndex: spec.sectionIndex, sectionHeading: spec.sectionHeading, afterParagraph: spec.afterParagraph, figureHtml: render(spec, content.stats) }))
    .filter((f) => f.figureHtml)
    .map(trustFigure);
}
