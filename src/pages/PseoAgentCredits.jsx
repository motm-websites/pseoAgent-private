import { useEffect, useMemo, useState } from 'react';
import { Coins, ArrowUp, ArrowDown, ArrowUpDown } from 'lucide-react';
import { fetchCredits, fetchCreditHistory } from '../api.js';
import { formatExactTimestamp } from '../lib/formatTimestamp.js';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import Card from '../components/ui/Card.jsx';
import Badge from '../components/ui/Badge.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import Alert from '../components/ui/Alert.jsx';
import PageHeader from '../components/ui/PageHeader.jsx';
import { Table, Th, Td, Tr } from '../components/ui/Table.jsx';
import { sortHistory, filterHistory, pageOf, nextSort } from '../lib/creditHistory.js';
import CreditAdminSections from '../components/pseo-agent/CreditAdminSections.jsx';
import ShellAdminSection from '../components/pseo-agent/ShellAdminSection.jsx';

// The credit system page: the signed-in user's balance and history, plus the
// admin part (give credits, accounts, credit values) for credit admins only
// (server/routes/credits.js).
const TYPE = {
  used: { label: 'Used', tone: 'neutral' },
  returned: { label: 'Returned', tone: 'running' },
  added: { label: 'Added', tone: 'live' },
  bought: { label: 'Bought', tone: 'live' },
  removed: { label: 'Removed', tone: 'failed' },
};

function activity(row) {
  if (row.type === 'used') return row.keyword ? `Page: ${row.keyword}` : 'Page generation';
  if (row.type === 'returned') return `${row.keyword ? `Page: ${row.keyword}` : 'Page'} (${row.reason === 'stopped' ? 'stopped' : row.reason === 'expired' ? 'interrupted' : 'failed'})`;
  return row.reason || '—';
}

// A column header that sorts the history when clicked (SCRUM-157).
function SortTh({ label, sortKey, sort, onSort, align }) {
  const active = sort.key === sortKey;
  const ArrowIcon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <Th align={align}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={`inline-flex items-center gap-1 uppercase tracking-wide hover:text-gray-900 ${active ? 'text-gray-900' : ''}`}
        aria-label={`Sort by ${label}`}
      >
        {label}
        <ArrowIcon className={`w-3 h-3 ${active ? '' : 'opacity-40'}`} />
      </button>
    </Th>
  );
}

export default function PseoAgentCredits() {
  const [account, setAccount] = useState(null);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const [reloadKey, setReloadKey] = useState(0);
  const [sort, setSort] = useState({ key: 'at', dir: 'desc' });
  const [typeFilter, setTypeFilter] = useState('all');
  const [page, setPage] = useState(1);
  const shown = useMemo(
    () => pageOf(sortHistory(filterHistory(history, typeFilter), { ...sort, activityOf: activity }), page),
    [history, typeFilter, sort, page]
  );
  const onSort = (key) => {
    setSort((current) => nextSort(current, key));
    setPage(1);
  };
  useEffect(() => {
    let cancelled = false;
    Promise.all([fetchCredits(), fetchCreditHistory()])
      .then(([a, h]) => {
        if (cancelled) return;
        setAccount(a);
        setHistory(h.history || []);
      })
      .catch((err) => !cancelled && setError(err.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  return (
    <PseoAgentLayout>
      <main className="px-4 py-10">
        <div className="max-w-4xl mx-auto space-y-4">
          <PageHeader backTo="/" backLabel="Back to projects" icon={Coins} title="Credits" subtitle="Your credit balance and every change to it." />
          {error && <Alert tone="danger">{error}</Alert>}
          {loading ? (
            <Skeleton className="h-40 w-full" />
          ) : (
            account && (
              <>
                <Card padding="lg">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <p className="text-xs uppercase tracking-wide text-gray-400">Available</p>
                      <p className="text-2xl font-semibold text-gray-900 tabular-nums">{account.available}</p>
                    </div>
                    <div>
                      <p className="text-xs uppercase tracking-wide text-gray-400">Balance</p>
                      <p className="text-2xl font-semibold text-gray-900 tabular-nums">{account.balance}</p>
                    </div>
                    <div>
                      <p className="text-xs uppercase tracking-wide text-gray-400">Held for pages in progress</p>
                      <p className="text-2xl font-semibold text-gray-900 tabular-nums">{account.reserved}</p>
                    </div>
                  </div>
                  {account.isInternal && <p className="text-xs text-gray-500 mt-3">Company account: usage is recorded, but generation is never blocked.</p>}
                </Card>

                <Card padding="none">
                  {history.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4">
                      <label className="flex items-center gap-2 text-xs text-gray-500">
                        Show
                        <select
                          value={typeFilter}
                          onChange={(e) => {
                            setTypeFilter(e.target.value);
                            setPage(1);
                          }}
                          className="rounded-lg border-gray-300 text-xs py-1"
                        >
                          <option value="all">All types</option>
                          {Object.entries(TYPE).map(([value, t]) => (
                            <option key={value} value={value}>
                              {t.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <p className="text-xs text-gray-400">Click a column heading to sort.</p>
                    </div>
                  )}
                  {history.length === 0 ? (
                    <p className="text-sm text-gray-500 p-6">No credit activity yet.</p>
                  ) : shown.rows.length === 0 ? (
                    <p className="text-sm text-gray-500 p-6">No records of this type.</p>
                  ) : (
                    <Table>
                      <thead>
                        <tr>
                          <SortTh label="Date" sortKey="at" sort={sort} onSort={onSort} />
                          <SortTh label="Activity" sortKey="activity" sort={sort} onSort={onSort} />
                          <SortTh label="Type" sortKey="type" sort={sort} onSort={onSort} />
                          <SortTh label="Credits" sortKey="credits" sort={sort} onSort={onSort} align="right" />
                          <Th align="right">Balance</Th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.rows.map((row, i) => {
                          const t = TYPE[row.type] || TYPE.used;
                          return (
                            <Tr key={`${row.at}-${i}`}>
                              <Td className="text-gray-500 whitespace-nowrap">{row.at ? formatExactTimestamp(row.at) : '—'}</Td>
                              <Td className="text-gray-700">
                                {activity(row)}
                                {row.type === 'used' && Array.isArray(row.breakdown) && row.breakdown.length > 0 && (
                                  <p className="text-xs text-gray-400 mt-0.5">{row.breakdown.map((b) => `${b.label} ${b.credits}`).join(' + ')}</p>
                                )}
                              </Td>
                              <Td>
                                <Badge tone={t.tone}>{t.label}</Badge>
                              </Td>
                              <Td align="right" className="tabular-nums">
                                {row.type === 'returned' ? `${row.credits} (not charged)` : `${row.credits > 0 ? '+' : ''}${row.credits}`}
                              </Td>
                              <Td align="right" className="tabular-nums text-gray-500">{row.balanceAfter ?? '—'}</Td>
                            </Tr>
                          );
                        })}
                      </tbody>
                    </Table>
                  )}
                  {shown.pages > 1 && (
                    <div className="flex items-center justify-end gap-3 px-4 py-3 text-xs text-gray-500">
                      <button type="button" className="font-medium text-accent disabled:opacity-40" disabled={shown.page <= 1} onClick={() => setPage(shown.page - 1)}>
                        Previous
                      </button>
                      <span>
                        Page {shown.page} of {shown.pages}
                      </span>
                      <button type="button" className="font-medium text-accent disabled:opacity-40" disabled={shown.page >= shown.pages} onClick={() => setPage(shown.page + 1)}>
                        Next
                      </button>
                    </div>
                  )}
                </Card>
                {account.isCreditAdmin && <CreditAdminSections onChange={() => setReloadKey((k) => k + 1)} />}
                {account.isCreditAdmin && <ShellAdminSection />}
              </>
            )
          )}
        </div>
      </main>
    </PseoAgentLayout>
  );
}
