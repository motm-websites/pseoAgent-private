import { useEffect, useState } from 'react';
import { GitBranch, Rocket, CheckCircle2, XCircle, Trash2 } from 'lucide-react';
import { fetchPublishTargets, savePublishTarget, deletePublishTarget, checkPublishTargetUrl } from '../api.js';
import Card from './ui/Card.jsx';
import Field from './ui/Field.jsx';
import Button from './ui/Button.jsx';
import Badge from './ui/Badge.jsx';
import Skeleton from './ui/Skeleton.jsx';
import Alert from './ui/Alert.jsx';
import DeploymentMethodFields, { EMPTY_DEPLOYMENT_FORMS, buildDeploymentConfigAndToken } from './pseo-agent/DeploymentMethodFields.jsx';

// PSEO publishing connections — "Final Stage: Deployment Integration"
// multi-connection support. A project can hold up to two independent
// connections at once: a 'github' SOURCE (commits pages) and a SEPARATE
// 'vercel'/'vps'/'wordpress' DEPLOYMENT (makes them live) — see
// server/pseo/publishTargets.js's pickSourceTarget()/pickDeploymentTarget().
// The deployment method field groups (Vercel/VPS/WordPress) live in
// DeploymentMethodFields.jsx, shared with PseoAgentSetup.jsx's own combined
// initial-setup form so the exact same fields never have to be maintained in
// two places.

function ConnectionBadge({ status }) {
  if (status === 'verified') {
    return (
      <Badge tone="live">
        <CheckCircle2 className="w-3 h-3 mr-1 inline" /> Connected
      </Badge>
    );
  }
  if (status === 'failed') {
    return (
      <Badge tone="failed">
        <XCircle className="w-3 h-3 mr-1 inline" /> Connection failed
      </Badge>
    );
  }
  return <Badge tone="neutral">Pending</Badge>;
}

function targetSummary(target) {
  const c = target.config || {};
  if (target.method === 'github') {
    return `${c.owner}/${c.repo}${c.branch ? ` (${c.branch})` : ''}${c.pseoOutputFolder ? ` → ${c.pseoOutputFolder}/` : ''}`;
  }
  if (target.method === 'vercel') return `Vercel — ${c.projectName || c.projectId}`;
  if (target.method === 'vps') return c.sshHost ? `VPS (SFTP) — ${c.sshHost}` : `VPS (webhook) — ${c.host || 'configured'}`;
  if (target.method === 'wordpress') return `WordPress — ${c.siteUrl}`;
  if (target.method === 's3') return `AWS S3 — ${c.bucket}${c.prefix ? `/${c.prefix}` : ''}`;
  return target.method;
}

// GitHub connections: which public URL serves the committed pages (checked by
// the server against real pages, urlProbe.js), or why none does.
function UrlCheck({ target, checking, onCheck }) {
  if (target.method !== 'github') return null;
  const check = target.config?.urlCheck;
  return (
    <div className="mt-2 text-xs">
      {check?.status === 'ok' && (
        <p className="text-gray-600 break-words">
          Pages are served at <span className="font-mono">{target.config.urlPattern}</span>
        </p>
      )}
      {check?.status === 'not-serving' && (
        <div className="text-danger">
          <p className="font-medium">{check.message}</p>
          <p className="text-gray-600 mt-0.5 break-words">
            {check.folder}/ is not served{check.site ? ` by ${check.site}` : ''} at any of: {(check.tried || []).map((t) => t.url).slice(0, 4).join(', ')}
          </p>
          {check.suggestions?.length > 0 && (
            <p className="text-gray-600 mt-0.5 break-words">Folders this site does serve: {check.suggestions.map((sug) => `${sug.folder}/ (${sug.pattern})`).join(', ')}</p>
          )}
        </div>
      )}
      {check?.status === 'unreachable' && (
        <div className="text-danger">
          <p className="font-medium">{check.message}</p>
          {check.detail && <p className="text-gray-600 mt-0.5 break-words">{check.detail}</p>}
        </div>
      )}
      {check?.status === 'error' && <p className="text-amber-700">{check.message}</p>}
      {!check && <p className="text-gray-500">Page URL not checked yet.</p>}
      <button type="button" onClick={onCheck} disabled={checking} className="mt-1 text-accent font-medium hover:underline disabled:opacity-50">
        {checking ? 'Checking… (up to a few minutes)' : 'Check page URL'}
      </button>
    </div>
  );
}

function ConnectedRow({ target, disconnecting, confirming, onStartDisconnect, onCancelDisconnect, onDisconnect, rowError, checkingUrl, onCheckUrl }) {
  return (
    <div className="rounded-xl border border-gray-200 bg-gray-50/60 px-3.5 py-3">
      <div className="flex items-center gap-3 flex-wrap">
        <span className="text-sm font-mono text-gray-700 flex-1 min-w-0 truncate">{targetSummary(target)}</span>
        <ConnectionBadge status={target.status} />
        {!confirming ? (
          <button type="button" onClick={onStartDisconnect} title="Disconnect" className="text-gray-400 hover:text-danger shrink-0 transition-colors">
            <Trash2 className="w-4 h-4" />
          </button>
        ) : (
          <span className="flex items-center gap-2 text-xs shrink-0">
            <span className="text-gray-500">Disconnect?</span>
            <button type="button" onClick={onDisconnect} disabled={disconnecting} className="text-danger font-medium hover:underline">
              {disconnecting ? 'Removing…' : 'Yes'}
            </button>
            <button type="button" onClick={onCancelDisconnect} className="text-gray-500 hover:underline">
              Cancel
            </button>
          </span>
        )}
      </div>
      <UrlCheck target={target} checking={checkingUrl} onCheck={onCheckUrl} />
      {rowError && <p className="text-xs text-danger mt-1.5">{rowError}</p>}
    </div>
  );
}

const EMPTY_SOURCE_FORM = { owner: '', repo: '', branch: '', pseoOutputFolder: '', token: '' };

export default function PublishTargetsSection({ projectId }) {
  const [targets, setTargets] = useState(null); // null = still loading
  const [loadError, setLoadError] = useState('');

  const [sourceForm, setSourceForm] = useState(EMPTY_SOURCE_FORM);
  const [sourceConnecting, setSourceConnecting] = useState(false);
  const [sourceError, setSourceError] = useState('');

  const [deployMethod, setDeployMethod] = useState('vercel');
  const [deployForms, setDeployForms] = useState(EMPTY_DEPLOYMENT_FORMS);
  const [deployConnecting, setDeployConnecting] = useState(false);
  const [deployError, setDeployError] = useState('');

  function handleDeployFieldChange(method, field, value) {
    setDeployForms((prev) => ({ ...prev, [method]: { ...prev[method], [field]: value } }));
  }

  const [disconnectingId, setDisconnectingId] = useState(null);
  const [confirmDisconnectId, setConfirmDisconnectId] = useState(null);
  const [rowErrors, setRowErrors] = useState({});
  const [checkingUrlId, setCheckingUrlId] = useState(null);

  useEffect(() => {
    fetchPublishTargets(projectId)
      .then(setTargets)
      .catch((err) => setLoadError(err.message));
  }, [projectId]);

  const sourceTarget = targets?.find((t) => t.method === 'github') || null;
  const deploymentTarget = targets?.find((t) => t.method !== 'github') || null;

  async function handleConnectSource(e) {
    e.preventDefault();
    if (sourceConnecting) return;
    setSourceConnecting(true);
    setSourceError('');
    try {
      const result = await savePublishTarget({
        projectId,
        method: 'github',
        config: {
          owner: sourceForm.owner.trim(),
          repo: sourceForm.repo.trim(),
          ...(sourceForm.branch.trim() ? { branch: sourceForm.branch.trim() } : {}),
          ...(sourceForm.pseoOutputFolder.trim() ? { pseoOutputFolder: sourceForm.pseoOutputFolder.trim() } : {}),
        },
        token: sourceForm.token.trim(),
      });
      setTargets((prev) => [...(prev || []).filter((t) => t.method !== 'github'), result]);
      // The token never needs to be held in this component's state again —
      // it's already been sent, verified, encrypted, and stored server-side.
      setSourceForm(EMPTY_SOURCE_FORM);
    } catch (err) {
      setSourceError(err.message);
    } finally {
      setSourceConnecting(false);
    }
  }

  async function handleConnectDeployment(e) {
    e.preventDefault();
    if (deployConnecting) return;
    setDeployConnecting(true);
    setDeployError('');
    try {
      const { config, token } = buildDeploymentConfigAndToken(deployMethod, deployForms);
      const result = await savePublishTarget({ projectId, method: deployMethod, config, token });
      setTargets((prev) => [...(prev || []).filter((t) => t.method === 'github'), result]);
      // Tokens never need to be held in this component's state again.
      setDeployForms((prev) => ({ ...prev, [deployMethod]: EMPTY_DEPLOYMENT_FORMS[deployMethod] }));
    } catch (err) {
      setDeployError(err.message);
    } finally {
      setDeployConnecting(false);
    }
  }

  async function handleDisconnect(id) {
    setDisconnectingId(id);
    setRowErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      await deletePublishTarget(id);
      setTargets((prev) => (prev || []).filter((t) => t.id !== id));
      setConfirmDisconnectId(null);
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [id]: err.message }));
    } finally {
      setDisconnectingId(null);
    }
  }

  // Starts the server's URL check, then polls until its result arrives.
  async function handleCheckUrl(target) {
    setCheckingUrlId(target.id);
    setRowErrors((prev) => ({ ...prev, [target.id]: '' }));
    try {
      await checkPublishTargetUrl(target.id);
      const before = target.config?.urlCheck?.checkedAt || null;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        const fresh = await fetchPublishTargets(projectId);
        setTargets(fresh);
        const now = fresh.find((t) => t.id === target.id)?.config?.urlCheck?.checkedAt || null;
        if (now && now !== before) break;
      }
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [target.id]: err.message }));
    } finally {
      setCheckingUrlId(null);
    }
  }

  function connectedRowProps(target) {
    return {
      checkingUrl: checkingUrlId === target.id,
      onCheckUrl: () => handleCheckUrl(target),
      target,
      disconnecting: disconnectingId === target.id,
      confirming: confirmDisconnectId === target.id,
      onStartDisconnect: () => setConfirmDisconnectId(target.id),
      onCancelDisconnect: () => setConfirmDisconnectId(null),
      onDisconnect: () => handleDisconnect(target.id),
      rowError: rowErrors[target.id],
    };
  }

  return (
    <Card>
      <div className="flex items-center gap-2 mb-1.5">
        <span className="flex w-8 h-8 items-center justify-center rounded-lg bg-accent-soft">
          <Rocket className="w-4 h-4 text-accent" />
        </span>
        <h2 className="font-semibold text-gray-900">Publishing connections</h2>
      </div>
      <p className="text-sm text-gray-500 mb-5 leading-relaxed pl-10">
        Connect where generated pages get committed (source) and, optionally, a separate place they actually deploy
        to (deployment). A normal generated site already deploys automatically and doesn't need either of these.
      </p>

      {loadError && <Alert tone="danger" className="mb-3">{loadError}</Alert>}
      {targets === null && !loadError && <Skeleton className="h-20 rounded-lg mb-4" />}

      {targets !== null && (
        <div className="space-y-5">
          <div>
            <div className="flex items-center gap-2 mb-2.5">
              <GitBranch className="w-3.5 h-3.5 text-gray-500" />
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-subtle-foreground">Source (GitHub)</h3>
            </div>
            {sourceTarget ? (
              <ConnectedRow {...connectedRowProps(sourceTarget)} />
            ) : (
              <form onSubmit={handleConnectSource} className="space-y-2">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Field
                    label="Owner / org"
                    placeholder="acme-inc"
                    value={sourceForm.owner}
                    onChange={(e) => setSourceForm((f) => ({ ...f, owner: e.target.value }))}
                    disabled={sourceConnecting}
                  />
                  <Field
                    label="Repository"
                    placeholder="acme-website"
                    value={sourceForm.repo}
                    onChange={(e) => setSourceForm((f) => ({ ...f, repo: e.target.value }))}
                    disabled={sourceConnecting}
                  />
                </div>
                <Field
                  label="Branch (optional)"
                  placeholder="main"
                  value={sourceForm.branch}
                  onChange={(e) => setSourceForm((f) => ({ ...f, branch: e.target.value }))}
                  disabled={sourceConnecting}
                />
                <Field
                  label="PSEO Output Folder (Optional)"
                  placeholder="pseo-pages"
                  name="pseo-output-folder"
                  autoComplete="off"
                  value={sourceForm.pseoOutputFolder}
                  onChange={(e) => setSourceForm((f) => ({ ...f, pseoOutputFolder: e.target.value }))}
                  disabled={sourceConnecting}
                  helperText="Usually leave this EMPTY — we pick a folder your site already shows. Only fill it if a developer gave you a folder (e.g. pseo-pages). Never type the repository name here."
                />
                <Field
                  label="Personal access token"
                  type="password"
                  autoComplete="new-password"
                  placeholder="ghp_…"
                  value={sourceForm.token}
                  onChange={(e) => setSourceForm((f) => ({ ...f, token: e.target.value }))}
                  disabled={sourceConnecting}
                  helperText="Needs Contents: Read and write on this repository."
                />
                {sourceError && <p className="text-xs text-danger">{sourceError}</p>}
                <Button
                  type="submit"
                  size="sm"
                  loading={sourceConnecting}
                  disabled={!sourceForm.owner.trim() || !sourceForm.repo.trim() || !sourceForm.token.trim()}
                >
                  Connect
                </Button>
              </form>
            )}
          </div>

          <div className="border-t border-gray-100" />

          <div>
            <div className="flex items-center gap-2 mb-2.5">
              <Rocket className="w-3.5 h-3.5 text-gray-500" />
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-subtle-foreground">Deployment</h3>
            </div>
            {deploymentTarget ? (
              <ConnectedRow {...connectedRowProps(deploymentTarget)} />
            ) : (
              <form onSubmit={handleConnectDeployment} className="space-y-3">
                <DeploymentMethodFields
                  method={deployMethod}
                  onMethodChange={setDeployMethod}
                  forms={deployForms}
                  onFieldChange={handleDeployFieldChange}
                  disabled={deployConnecting}
                />
                {deployError && <p className="text-xs text-danger">{deployError}</p>}
                <Button type="submit" size="sm" loading={deployConnecting}>
                  Connect
                </Button>
              </form>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
