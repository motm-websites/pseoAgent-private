import { parseReferenceUrl } from './sourceClassifier.js';
import { chartFigures } from './statCharts.js';

// Rendering for verified statistics (content.stats, pageStats.js), shared by
// every renderer: static HTML, WordPress body, React and Next.js.
//   [S2] in the text -> superscript link to stat s2's source page
//   content.stats    -> a "Data sources" list near the references
// The Data sources list is built from content.stats on its own — it never
// goes through sanitizeReferences(), whose allowlist would drop newspapers.
// A page without content.stats renders exactly as before.

export const DATA_SOURCES_HEADING = 'Data sources';
const MARKER_RE = /\s?\[S(\d{1,2})\]/gi;
const REF_SUP_RE = /<sup class="pseo-stat-ref">[\s\S]*?<\/sup>/g;

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// PDF metadata titles are often the file name ("Report Card_Final.cdr").
// Those read badly to a visitor, so they become "<domain> <document type>".
const FILENAME_TITLE_RE = /\.(cdr|pdf|docx?|xlsx?|pptx?|indd|ai|psd)\b|_|\bfinal\b/i;

function documentType(url) {
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (path.endsWith('.pdf')) return 'PDF report';
  if (/\.(docx?|odt)$/.test(path)) return 'document';
  if (/\.(xlsx?|csv)$/.test(path)) return 'data file';
  return 'web page';
}

export function displaySourceTitle(stat) {
  const title = String(stat?.sourceTitle || '').trim();
  if (title && !FILENAME_TITLE_RE.test(title)) return title;
  return `${stat.domain} ${documentType(stat.url)}`;
}

// Only stats with a safe https source can be linked or listed.
function usableStats(stats) {
  const out = new Map();
  for (const s of Array.isArray(stats) ? stats : []) {
    const parsed = parseReferenceUrl(s?.sourceUrl);
    if (parsed && /^s\d{1,2}$/i.test(String(s?.id))) out.set(String(s.id).toLowerCase(), { ...s, url: parsed.url, domain: parsed.domain });
  }
  return out;
}

// `cited` (optional Set, shared across one page): a stat already linked
// earlier on the page has its later markers dropped — each stat is cited at
// most once per page.
export function linkStatMarkers(html, stats, cited = null) {
  if (!html) return html;
  const byId = usableStats(stats);
  return String(html).replace(MARKER_RE, (_, n) => {
    const id = `s${Number(n)}`;
    const s = byId.get(id);
    if (!s) return ''; // unknown marker: drop it, never show a dangling [S9]
    if (cited) {
      if (cited.has(id)) return ''; // 2nd+ citation of the same stat
      cited.add(id);
    }
    return `<sup class="pseo-stat-ref"><a href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer nofollow" title="${escapeHtml(displaySourceTitle(s))}">[${Number(n)}]</a></sup>`;
  });
}

// For plain-text uses of the same HTML (FAQ JSON-LD): no "[1]" in the answer.
export function stripStatRefs(html) {
  return String(html || '').replace(REF_SUP_RE, '');
}

// A copy of content with every [Sn] marker linked, each stat cited at most
// once: the first marker in reading order (sections, FAQ, conclusion) is
// linked, later markers for the same stat are removed. Unchanged when the
// page has no content.stats (stats feature off).
// `chartMode`: 'svg' (static HTML, React, Next.js) or 'html' (WordPress, which
// may strip <svg>). Charts from content.charts are added to the images list
// so the renderers' existing image placement puts them in their section.
export function applyStatCitations(content, { chartMode = 'svg' } = {}) {
  if (!content || !Array.isArray(content.stats)) return content;
  const charts = chartFigures(content, chartMode);
  const images = charts.length ? [...(Array.isArray(content.images) ? content.images : []), ...charts] : content.images;
  const cited = new Set();
  const link = (html) => linkStatMarkers(html, content.stats, cited);
  // Built step by step so markers are processed in page order.
  const answerFirst = link(content.answerFirst);
  const sections = Array.isArray(content.sections) ? content.sections.map((s) => ({ ...s, bodyHtml: link(s?.bodyHtml) })) : content.sections;
  const faq = Array.isArray(content.faq) ? content.faq.map((f) => ({ ...f, answerHtml: link(f?.answerHtml) })) : content.faq;
  const conclusion = content.conclusion ? { ...content.conclusion, bodyHtml: link(content.conclusion.bodyHtml) } : content.conclusion;
  return { ...content, answerFirst, sections, faq, conclusion, images };
}

// Plain HTML with inline styles (WordPress bodies carry no stylesheet), the
// same shape as the References section. Stats sharing one source URL are one
// entry carrying all their numbers ("[2][3]"). Empty when there are no stats.
export function renderDataSourcesHtml(stats) {
  const bySource = new Map(); // url -> stats citing it, in first-cited order
  for (const s of usableStats(stats).values()) {
    if (!bySource.has(s.url)) bySource.set(s.url, []);
    bySource.get(s.url).push(s);
  }
  if (!bySource.size) return '';
  const items = [...bySource.values()]
    .map((group) => {
      const first = group[0];
      const numbers = group.map((s) => Number(String(s.id).slice(1)));
      const date = group.map((s) => s.publishedDate).find(Boolean);
      const meta = [first.domain, date].filter(Boolean).map(escapeHtml).join(', ');
      return `      <li id="pseo-stat-${numbers[0]}" style="margin:0 0 0.5rem;line-height:1.5;">${numbers.map((n) => `[${n}]`).join('')} <a href="${escapeHtml(first.url)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(displaySourceTitle(first))}</a> <span class="pseo-source-meta" style="color:#6b7280;font-size:0.85em;">(${meta})</span></li>`;
    })
    .join('\n');
  return `    <section class="pseo-data-sources">
      <h2>${DATA_SOURCES_HEADING}</h2>
      <ul class="pseo-source-list" style="list-style:none;padding:0;margin:0;">
${items}
      </ul>
    </section>`;
}
