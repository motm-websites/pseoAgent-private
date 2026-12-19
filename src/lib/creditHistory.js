// Sorting, filtering and paging for the Credits page history table
// (SCRUM-157). Pure functions, so they can be tested without a browser.

export const SORT_KEYS = ['at', 'activity', 'type', 'credits'];
export const PAGE_SIZE = 25;

function valueFor(row, key, activityOf) {
  if (key === 'at') return row.at ? Date.parse(row.at) || 0 : 0;
  if (key === 'credits') return Number(row.credits) || 0;
  if (key === 'activity') return String(activityOf ? activityOf(row) : row.keyword || row.reason || '').toLowerCase();
  return String(row[key] ?? '').toLowerCase();
}

// Returns a new array; ties keep the newest first, so the order is stable.
export function sortHistory(rows, { key = 'at', dir = 'desc', activityOf } = {}) {
  const sign = dir === 'asc' ? 1 : -1;
  return [...(rows || [])]
    .map((row, i) => ({ row, i }))
    .sort((a, b) => {
      const va = valueFor(a.row, key, activityOf);
      const vb = valueFor(b.row, key, activityOf);
      if (va < vb) return -1 * sign;
      if (va > vb) return 1 * sign;
      return a.i - b.i;
    })
    .map(({ row }) => row);
}

export function filterHistory(rows, type = 'all') {
  return type === 'all' ? rows || [] : (rows || []).filter((r) => r.type === type);
}

export function pageOf(rows, page, size = PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil((rows || []).length / size));
  const current = Math.min(Math.max(1, page), pages);
  return { rows: (rows || []).slice((current - 1) * size, current * size), page: current, pages };
}

// Clicking a column: same column flips the direction; a new one starts at the
// natural direction (newest / largest first, A to Z for text).
export function nextSort(current, key) {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: key === 'at' || key === 'credits' ? 'desc' : 'asc' };
}
