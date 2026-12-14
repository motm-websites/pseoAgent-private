import { useEffect, useState } from 'react';
import { fetchCreditSettings, saveCreditSettings, fetchCreditAccounts, grantCredits } from '../../api.js';
import Card from '../ui/Card.jsx';
import Badge from '../ui/Badge.jsx';
import Button from '../ui/Button.jsx';
import Field from '../ui/Field.jsx';
import Skeleton from '../ui/Skeleton.jsx';
import Alert from '../ui/Alert.jsx';
import { Table, Th, Td, Tr } from '../ui/Table.jsx';

// Admin part of the Credits page (server/routes/credits.js /admin/*): giving
// or removing credits for a user, accounts, and credit values. Rendered only
// for credit admins; the server refuses every action here for anyone else.
const COMPONENTS = [
  { key: 'content', label: 'Content (always included)' },
  { key: 'toc', label: 'Table of contents (left or right)' },
  { key: 'sticky_cta', label: 'Sticky CTA (left or right side)' },
  { key: 'interactive_cta', label: 'Interactive CTA' },
  { key: 'image', label: 'Image (each, up to 2)' },
  // Must match server/billing/creditRules.js DEFAULT_COMPONENT_CREDITS keys:
  // PUT /api/credits/admin/settings requires every one of them.
  { key: 'stats', label: 'Data-backed statistics & charts (only when 2+ stats are used)' },
  { key: 'graphs', label: 'Graphs & charts (only when a chart is on the page)' },
];
const MODE_LABEL = { shadow: 'Shadow: usage is recorded, nobody is blocked', enforce: 'Enforce: customers without enough credits are blocked', off: 'Off: credits are not used' };

export default function CreditAdminSections({ onChange }) {
  const [settings, setSettings] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [loadError, setLoadError] = useState('');
  const [settingsMsg, setSettingsMsg] = useState({ tone: '', text: '' });
  const [savingSettings, setSavingSettings] = useState(false);
  const [grant, setGrant] = useState({ userId: '', credits: '', reason: '' });
  const [grantMsg, setGrantMsg] = useState({ tone: '', text: '' });
  const [granting, setGranting] = useState(false);

  async function loadAccounts() {
    const a = await fetchCreditAccounts();
    setAccounts(a.accounts || []);
  }

  useEffect(() => {
    (async () => {
      try {
        const s = await fetchCreditSettings();
        setSettings({ ...s, componentCredits: { ...s.componentCredits } });
        await loadAccounts();
      } catch (err) {
        setLoadError(err.message);
      }
    })();
  }, []);

  async function handleSaveSettings() {
    setSavingSettings(true);
    setSettingsMsg({ tone: '', text: '' });
    try {
      const componentCredits = Object.fromEntries(COMPONENTS.map((c) => [c.key, Number(settings.componentCredits[c.key])]));
      await saveCreditSettings({ componentCredits, sectionRewriteCredits: Number(settings.sectionRewriteCredits) });
      setSettingsMsg({ tone: 'success', text: 'Saved. New values apply to pages generated from now on.' });
    } catch (err) {
      setSettingsMsg({ tone: 'danger', text: err.message });
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleGrant(e) {
    e.preventDefault();
    setGranting(true);
    setGrantMsg({ tone: '', text: '' });
    try {
      const credits = Number(grant.credits);
      const r = await grantCredits({ userId: grant.userId, credits, reason: grant.reason });
      setGrantMsg({ tone: 'success', text: `${credits > 0 ? 'Added' : 'Removed'} ${Math.abs(credits)} credits. New balance: ${r.balance}.` });
      setGrant((g) => ({ ...g, credits: '', reason: '' }));
      await loadAccounts();
      onChange?.();
    } catch (err) {
      setGrantMsg({ tone: 'danger', text: err.message });
    } finally {
      setGranting(false);
    }
  }

  if (loadError) return <Alert tone="danger">{loadError}</Alert>;
  if (!settings) return <Skeleton className="h-40 w-full" />;

  return (
            <>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-gray-400 pt-4">Admin</h2>
              <Card padding="lg">
                <h2 className="text-sm font-semibold text-gray-900 mb-1">Give or remove credits</h2>
                <p className="text-xs text-gray-500 mb-4">Use a minus number to remove. The reason is saved in the user's credit history.</p>
                <form onSubmit={handleGrant} className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                  <Field as="select" label="User" id="grant-user" value={grant.userId} onChange={(e) => setGrant((g) => ({ ...g, userId: e.target.value }))} required>
                    <option value="">Choose a user</option>
                    {accounts.map((a) => (
                      <option key={a.userId} value={a.userId}>
                        {a.email || a.userId}
                      </option>
                    ))}
                  </Field>
                  <Field label="Credits" id="grant-credits" type="number" step="1" value={grant.credits} onChange={(e) => setGrant((g) => ({ ...g, credits: e.target.value }))} required />
                  <Field label="Reason" id="grant-reason" value={grant.reason} onChange={(e) => setGrant((g) => ({ ...g, reason: e.target.value }))} required />
                  <div className="sm:col-span-3 flex items-center gap-3">
                    <Button type="submit" loading={granting}>
                      Give credits
                    </Button>
                    {grantMsg.text && <span className={`text-sm ${grantMsg.tone === 'danger' ? 'text-danger' : 'text-success'}`}>{grantMsg.text}</span>}
                  </div>
                </form>
              </Card>

              <Card padding="none">
                <div className="p-5 pb-3">
                  <h2 className="text-sm font-semibold text-gray-900">Accounts</h2>
                </div>
                <Table>
                  <thead>
                    <tr>
                      <Th>User</Th>
                      <Th>Account</Th>
                      <Th align="right">Available</Th>
                      <Th align="right">Balance</Th>
                      <Th align="right">Held</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {accounts.map((a) => (
                      <Tr key={a.userId}>
                        <Td className="text-gray-700">{a.email || a.userId}</Td>
                        <Td>
                          <Badge tone={a.isInternal ? 'running' : 'neutral'}>{a.isInternal ? 'Company' : 'Customer'}</Badge>
                        </Td>
                        <Td align="right" className="tabular-nums">{a.available}</Td>
                        <Td align="right" className="tabular-nums text-gray-500">{a.balance}</Td>
                        <Td align="right" className="tabular-nums text-gray-500">{a.reserved}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </Card>

              <Card padding="lg">
                <h2 className="text-sm font-semibold text-gray-900 mb-1">Credits per page part</h2>
                <p className="text-xs text-gray-500 mb-4">A page's credits are the sum of the parts it includes. The standard CTA box at the end of the article is part of Content. Re-publishing is free.</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {COMPONENTS.map((c) => (
                    <Field
                      key={c.key}
                      label={c.label}
                      id={`credit-${c.key}`}
                      type="number"
                      min={0}
                      step={1}
                      value={settings.componentCredits[c.key]}
                      onChange={(e) => setSettings((s) => ({ ...s, componentCredits: { ...s.componentCredits, [c.key]: e.target.value } }))}
                    />
                  ))}
                  <Field
                    label="Single section rewrite"
                    id="credit-section-rewrite"
                    type="number"
                    min={0}
                    step={1}
                    value={settings.sectionRewriteCredits}
                    onChange={(e) => setSettings((s) => ({ ...s, sectionRewriteCredits: e.target.value }))}
                  />
                </div>
                <div className="flex items-center gap-3 mt-4">
                  <Button onClick={handleSaveSettings} loading={savingSettings}>
                    Save credit values
                  </Button>
                  {settingsMsg.text && <span className={`text-sm ${settingsMsg.tone === 'danger' ? 'text-danger' : 'text-success'}`}>{settingsMsg.text}</span>}
                </div>
                <p className="text-xs text-gray-500 mt-4">Mode: {MODE_LABEL[settings.mode] || settings.mode}</p>
              </Card>
            </>
  );
}
