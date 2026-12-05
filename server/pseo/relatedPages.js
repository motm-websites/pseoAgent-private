// ============================================================================
// Internal linking to the site's own previously published PSEO pages, and the
// "Related pages" section at the end of each page.
//
// Builds authority across a site's pages without any AI call: published
// pages are read from lpb_pseo_entries (publishEntry.js), offered to the page
// planner as link targets next to the site's own routes (linkablePages()),
// and the closest matches by keyword/title overlap are listed at the end of
// the page (selectRelatedPages() + renderRelatedPagesHtml(), used by every
// renderer next to the references section).
// ============================================================================

export const RELATED_PAGES_HEADING = 'Related pages';
export const MAX_RELATED_PAGES = 4;
const MIN_RELATED_PAGES = 3;

const STOP_WORDS = new Set(
  'a an and are as at be best by for from guide how in into is it of on or the to vs what why with your you top tips ways'.split(' ')
);

function words(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
  );
}

// A published entry's public site path. The live URL is the address the
// live check confirmed, so it wins. page_path is where the file sits in the
// repo, which is not always its public path: a site with its own output
// folder keeps pseo-pages/<slug>.html in the repo and serves it at /<slug>.
// page_path is only used when there is no usable live URL. null when
// neither is usable.
function livePath(liveUrl) {
  try {
    const p = new URL(liveUrl).pathname;
    return p && p !== '/' ? p : null;
  } catch {
    return null;
  }
}

function storedPath(entry) {
  const stored = typeof entry?.page_path === 'string' ? entry.page_path.trim() : '';
  return stored.startsWith('/') && !stored.startsWith('//') ? stored : null;
}

export function publishedPagePath(entry) {
  return livePath(entry?.live_url) || storedPath(entry);
}

// Repo paths that earlier pages linked to by mistake (page_path) mapped to
// the page's real public path (live URL), for every published entry where the
// two differ. Used to repair links in content saved before this fix.
export function staleLinkMap(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const stored = storedPath(row);
    const live = livePath(row?.live_url);
    if (stored && live && stored !== live) map.set(stored, live);
  }
  return map;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Rewrites href="<stale repo path>" to the live path in every string of saved
// content, and fixes saved relatedPages entries. Returns content unchanged
// (same object) when there is nothing to repair.
export function repairPublishedLinks(content, map) {
  if (!content || !(map instanceof Map) || !map.size) return content;
  const patterns = [...map].map(([from, to]) => [new RegExp(`(href=\\\\?["'])${escapeRegExp(from)}(\\\\?["'#?])`, 'g'), to]);
  let json = JSON.stringify(content);
  const before = json;
  for (const [re, to] of patterns) json = json.replace(re, (_, a, b) => `${a}${to}${b}`);
  const next = json === before ? { ...content } : JSON.parse(json);
  if (Array.isArray(next.relatedPages)) {
    next.relatedPages = next.relatedPages.map((r) => (r && map.has(r.path) ? { ...r, path: map.get(r.path) } : r));
  }
  return JSON.stringify(next) === before ? content : next;
}

// Rows from lpb_pseo_entries ({ id, keyword, page_path, live_url, title,
// published_at }) → link targets { path, title, url, keyword, kind }.
export function toPublishedPages(rows, excludeEntryId) {
  const seen = new Set();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.id === excludeEntryId) continue;
    const path = publishedPagePath(row);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push({ path, title: row.title || row.keyword || path, url: row.live_url || null, keyword: row.keyword || null, kind: 'article' });
  }
  return out;
}

// Every page this site can link to: its own routes plus its published PSEO
// pages (siteProfile.publishedPages, set by getContentForEntry()). Used for
// the planner's link list and every internal-link validity check, so a link
// to a published article is never treated as an invented path.
export function linkablePages(siteProfile) {
  const own = Array.isArray(siteProfile?.existingPages) ? siteProfile.existingPages : [];
  const published = Array.isArray(siteProfile?.publishedPages) ? siteProfile.publishedPages : [];
  const seen = new Set(own.map((p) => p?.path));
  return [...own, ...published.filter((p) => p?.path && !seen.has(p.path))];
}

// The closest published pages to this one by keyword/title word overlap;
// topped up with the most recent ones (same site, same niche) so the section
// has at least MIN_RELATED_PAGES entries when that many exist.
export function selectRelatedPages({ keyword, title, publishedPages, max = MAX_RELATED_PAGES }) {
  const pages = Array.isArray(publishedPages) ? publishedPages : [];
  if (!pages.length) return [];
  const mine = words(`${keyword || ''} ${title || ''}`);
  const scored = pages.map((p, index) => {
    const theirs = words(`${p.keyword || ''} ${p.title || ''}`);
    let overlap = 0;
    for (const w of theirs) if (mine.has(w)) overlap++;
    return { p, overlap, index };
  });
  const relevant = scored.filter((s) => s.overlap > 0).sort((a, b) => b.overlap - a.overlap || a.index - b.index);
  const picked = relevant.slice(0, max).map((s) => s.p);
  if (picked.length < MIN_RELATED_PAGES) {
    for (const s of scored) {
      if (picked.length >= Math.min(MIN_RELATED_PAGES, max)) break;
      if (!picked.includes(s.p)) picked.push(s.p);
    }
  }
  return picked.map((p) => ({ title: p.title, path: p.path }));
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Plain HTML so every renderer (static HTML, the React/TSX page, the Next.js
// component) can place it the same way it places the data-sources block.
export function renderRelatedPagesHtml(relatedPages) {
  const items = (Array.isArray(relatedPages) ? relatedPages : []).filter(
    (r) => r && typeof r.path === 'string' && r.path.startsWith('/') && !r.path.startsWith('//') && r.title
  );
  if (!items.length) return '';
  return `    <section class="pseo-related-pages">
      <h2>${escapeHtml(RELATED_PAGES_HEADING)}</h2>
      <ul style="margin:0;padding-left:1.25rem;">
${items.map((r) => `        <li style="margin:0 0 0.5rem;line-height:1.5;"><a href="${escapeHtml(r.path)}">${escapeHtml(r.title)}</a></li>`).join('\n')}
      </ul>
    </section>`;
}
