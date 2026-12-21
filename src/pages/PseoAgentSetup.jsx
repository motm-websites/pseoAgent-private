import { useState, useEffect } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { Search, GitBranch, CheckCircle2, XCircle, Loader2, KeyRound, Server, ArrowLeft, Sparkles, Rocket } from 'lucide-react';
import { analyzeAndRunPseo, fetchAiConfig } from '../api.js';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import KeywordsInput, { aiPlansKeywords, countTypedKeywords } from '../components/pseo-agent/KeywordsInput.jsx';
import DeploymentMethodFields, {
  DEPLOYMENT_METHODS,
  EMPTY_DEPLOYMENT_FORMS,
  buildDeploymentConfigAndToken,
  isDeploymentFormComplete,
} from '../components/pseo-agent/DeploymentMethodFields.jsx';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import Badge from '../components/ui/Badge.jsx';
import Alert, { InlineError } from '../components/ui/Alert.jsx';
import SegmentedControl from '../components/ui/SegmentedControl.jsx';
import SectionLabel from '../components/ui/SectionLabel.jsx';

// Same "http(s), well-formed" bar as the backend's own intakeWebsiteUrl()
// (server/pseo/websiteUrlIntake.js) — a UX nicety only (a fast, friendly
// error before ever hitting the network), not the source of truth; the
// backend re-validates independently and is what actually decides.
function validateUrl(raw) {
  const trimmed = (raw || '').trim();
  if (!trimmed) return 'Enter a website URL';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return 'Enter a valid URL, including https://';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'URL must start with http:// or https://';
  }
  if (!parsed.hostname.includes('.')) {
    return 'Enter a valid website URL';
  }
  // The last part of the domain must look like a real ending (.com, .agency,
  // .co.in…). The server also checks the domain exists, which catches an
  // ending that is left off entirely (e.g. "client.forgegrowth").
  const tld = parsed.hostname.split('.').pop();
  if (!/^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i.test(tld)) {
    return 'Check the end of the address, for example .com';
  }
  return '';
}

function ConnectionBadge({ state }) {
  if (state === 'verifying') {
    return (
      <Badge tone="running">
        <Loader2 className="w-3 h-3 animate-spin mr-1 inline" /> Verifying…
      </Badge>
    );
  }
  if (state === 'connected') {
    return (
      <Badge tone="live">
        <CheckCircle2 className="w-3 h-3 mr-1 inline" /> Connected
      </Badge>
    );
  }
  if (state === 'failed') {
    return (
      <Badge tone="failed">
        <XCircle className="w-3 h-3 mr-1 inline" /> Connection failed
      </Badge>
    );
  }
  return <Badge tone="neutral">Not connected</Badge>;
}

// The 4 publishing destinations — the user picks exactly ONE. GitHub is
// listed alongside the 3 deployment methods rather than being a separate,
// always-required "source" the others sit on top of — only the SELECTED
// method's credentials are collected/required (server/pseo/pseoRoutes.js's
// POST /analyze-and-run validates the same way: GitHub's owner/repo/token
// are only required when method === 'github').
const PUBLISH_METHOD_OPTIONS = [{ value: 'github', label: 'GitHub' }, ...DEPLOYMENT_METHODS];

// Real max enforced server-side (pseoRoutes.js's
// `Math.min(20, Math.max(1, Number(pagesToGenerate) || 5))`) — the dropdown
// never offers a value the backend would silently clamp down.
const MAX_PAGES = 20;
const PAGE_COUNT_VALUES = Array.from({ length: MAX_PAGES }, (_, i) => i + 1);

// The PSEO Agent's combined setup screen — the one and only entry point
// into the workflow (besides the home page's CTA). Only the selected
// publishing method's fields are ever shown or required; switching methods
// clears the credentials already entered rather than continuing to hold
// onto/potentially submit fields for a method that's no longer selected.
export default function PseoAgentSetup() {
  const navigate = useNavigate();
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [keywordInput, setKeywordInput] = useState('');
  const [aiSuggest, setAiSuggest] = useState(false);
  // Resource-Based CTA feature, Phase 1 — optional. Crawled once server-side
  // at submit time and stored on the project; no CTA generation happens
  // from this yet (see pseoRoutes.js's POST /analyze-and-run).
  const [resourcePageUrl, setResourcePageUrl] = useState('');

  const [publishMethod, setPublishMethod] = useState('github');
  const [owner, setOwner] = useState('');
  const [repo, setRepo] = useState('');
  const [branch, setBranch] = useState('');
  const [pseoOutputFolder, setPseoOutputFolder] = useState('');
  const [githubToken, setGithubToken] = useState('');
  const [deployForms, setDeployForms] = useState(EMPTY_DEPLOYMENT_FORMS);
  function handleDeployFieldChange(method, field, value) {
    setDeployForms((prev) => ({ ...prev, [method]: { ...prev[method], [field]: value } }));
  }

  const [pagesToGenerate, setPagesToGenerate] = useState(5);
  // Word-count-selector feature — no selection means "use the server's own
  // existing default range," never an error or a forced choice.

  // AI provider/model — a real project-level setting, not a global default
  // (server/lib/aiProvider.js's AI_MODELS registry, fetched fresh so this
  // list can never drift from what the backend actually supports).
  // Pre-selected to OpenAI: Anthropic currently has no API credits, so
  // Claude would fail immediately if left as the default here — this is a
  // starting point the user can change, never a permanent restriction (see
  // the Claude option's own "Currently unavailable" note below, and
  // PATCH /projects/:id/ai-config for changing it later once credits return).
  const [aiProviders, setAiProviders] = useState([]);
  const [aiProvider, setAiProvider] = useState('openai');
  const [aiModel, setAiModel] = useState('gpt-6.1-terra');
  useEffect(() => {
    fetchAiConfig()
      .then(({ providers }) => {
        setAiProviders(providers || []);
        // If OpenAI's key isn't actually configured on this server, don't
        // default to a selection that would just fail — fall back to
        // whichever provider genuinely has a key present, if any.
        const openaiEntry = (providers || []).find((p) => p.id === 'openai');
        if (!openaiEntry?.keyConfigured) {
          const firstConfigured = (providers || []).find((p) => p.keyConfigured);
          if (firstConfigured) {
            setAiProvider(firstConfigured.id);
            setAiModel(firstConfigured.models?.[0]?.id || '');
          }
        }
      })
      .catch(() => {
        // Non-fatal — the backend still applies its own env-based default if
        // aiProvider/aiModel end up omitted from the request entirely; this
        // selector is a UX nicety, not the source of truth.
      });
  }, []);
  function handleSelectAiProvider(providerId) {
    setAiProvider(providerId);
    const entry = aiProviders.find((p) => p.id === providerId);
    setAiModel(entry?.models?.[0]?.id || '');
  }
  const selectedProviderEntry = aiProviders.find((p) => p.id === aiProvider);
  const aiProviderOptions = aiProviders.map((p) => ({ value: p.id, label: p.label, dot: p.keyConfigured ? 'bg-emerald-400' : 'bg-gray-300' }));

  const [fieldErrors, setFieldErrors] = useState({});
  const [connectionState, setConnectionState] = useState('idle'); // idle | verifying | connected | failed
  const [status, setStatus] = useState('idle'); // idle | loading | success | error
  const [serverError, setServerError] = useState('');

  const submitting = status === 'loading' || status === 'success';

  function handleSelectMethod(method) {
    if (method === publishMethod) return;
    setPublishMethod(method);
    setFieldErrors({});
    setConnectionState('idle');
  }

  function validate() {
    const errors = {};
    const urlError = validateUrl(websiteUrl);
    if (urlError) errors.websiteUrl = urlError;

    if (publishMethod === 'github') {
      if (!owner.trim()) errors.owner = 'Repository owner/org is required';
      if (!repo.trim()) errors.repo = 'Repository name is required';
      if (!githubToken.trim()) errors.token = 'A GitHub personal access token is required';
    } else if (!isDeploymentFormComplete(publishMethod, deployForms)) {
      errors.method = 'Fill in every required field for the selected publishing method.';
    }
    return errors;
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (submitting) return; // guards against a double-click/double-Enter firing two submits

    const errors = validate();
    setFieldErrors(errors);
    if (Object.keys(errors).length) return;

    setServerError('');
    setConnectionState('verifying');
    setStatus('loading');

    try {
      let config;
      let token;
      if (publishMethod === 'github') {
        config = {
          owner: owner.trim(),
          repo: repo.trim(),
          ...(branch.trim() ? { branch: branch.trim() } : {}),
          ...(pseoOutputFolder.trim() ? { pseoOutputFolder: pseoOutputFolder.trim() } : {}),
        };
        token = githubToken.trim();
      } else {
        ({ config, token } = buildDeploymentConfigAndToken(publishMethod, deployForms));
      }

      const result = await analyzeAndRunPseo({
        websiteUrl: websiteUrl.trim(),
        companyName: companyName.trim(),
        method: publishMethod,
        config,
        token,
        pagesToGenerate,
        keywordInput: keywordInput.trim() || undefined,
        aiSuggest,
        aiProvider,
        aiModel,
        resourcePageUrl: resourcePageUrl.trim() || undefined,
      });
      if (!result?.project?.id) throw new Error('Analysis started but no project was created — check the server logs.');
      setConnectionState('connected');
      setStatus('success');
      // Credentials never need to be held in this component's state again —
      // they've already been sent, verified, encrypted, and stored server-side.
      setGithubToken('');
      setDeployForms(EMPTY_DEPLOYMENT_FORMS);
      // Connection verified → Content Preferences → keyword review →
      // finalize (the only action that starts generation). Never straight
      // to the run/progress page. Candidate keywords are passed via router
      // state (forwarded by the preferences page) for an instant first
      // render; the review page re-fetches them (they're already real,
      // persisted rows) if this state is ever missing, e.g. after a reload.
      navigate(`/projects/${result.project.id}/preferences`, {
        state: {
          project: result.project,
          plan: result.plan,
          entries: result.entries,
          inputAnalysis: result.inputAnalysis,
          warnings: result.warnings || [],
        },
      });
    } catch (err) {
      setServerError(err.message);
      setStatus('error');
      // A failure could be the credential verification itself, or a later
      // step (project creation, saving the target) — either way there's no
      // confirmed working connection yet, so the badge reads as failed
      // rather than guessing which stage broke.
      setConnectionState('failed');
    }
  }

  return (
    <PseoAgentLayout showNewLink={false}>
      <main className="px-4 py-10">
        <div className="max-w-xl mx-auto">
          <Link to="/" className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-900 mb-5 transition-colors">
            <ArrowLeft className="w-4 h-4" /> Back to dashboard
          </Link>
          <Card padding="lg">
            <div className="flex items-center gap-2 mb-1.5">
              <span className="flex w-8 h-8 items-center justify-center rounded-lg bg-accent-soft">
                <Search className="w-4 h-4 text-accent" />
              </span>
              <h1 className="text-xl font-bold text-gray-900 tracking-tight">Start a PSEO Strategy</h1>
            </div>
            <p className="text-sm text-gray-500 mb-8 leading-relaxed">
              Enter your website, choose where pages get published, and pick a page count. Once you click Analyze,
              we plan a batch of keyword-targeted page opportunities — from your own keyword/topic if you give one,
              or automatically from your site otherwise — and show them to you for review before anything is
              generated. Once you finalize your keyword list, pages publish one at a time — each one generated,
              validated, published, and confirmed live before the next starts.
            </p>

            <form onSubmit={handleSubmit} className="space-y-7" noValidate>
              <div className="space-y-5">
                <div>
                  <Field noAutofill
                    label="Website URL"
                    required
                    type="url"
                    inputMode="url"
                    placeholder="https://example.com"
                    value={websiteUrl}
                    onChange={(e) => {
                      setWebsiteUrl(e.target.value);
                      if (fieldErrors.websiteUrl) setFieldErrors((f) => ({ ...f, websiteUrl: '' }));
                    }}
                    disabled={submitting}
                    helperText="The site we'll analyze to build your content strategy."
                  />
                  <InlineError>{fieldErrors.websiteUrl}</InlineError>
                </div>

                <Field noAutofill
                  label="Company name (optional)"
                  placeholder="Acme Corp"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  disabled={submitting}
                  helperText="Leave blank and we'll use your site's own title."
                />

                <KeywordsInput value={keywordInput} onChange={setKeywordInput} aiSuggest={aiSuggest} onAiSuggestChange={setAiSuggest} disabled={submitting} />

                <Field noAutofill
                  label="Resource Page URL (optional)"
                  type="url"
                  inputMode="url"
                  placeholder="https://example.com/resources"
                  value={resourcePageUrl}
                  onChange={(e) => setResourcePageUrl(e.target.value)}
                  disabled={submitting}
                  helperText="If you have a page listing guides, tools, or other resources, we'll analyze it once to find resources relevant to your generated content. Leave blank to skip this."
                />
              </div>

              <div className="border-t border-gray-100 pt-6">
                <SectionLabel icon={Sparkles}>AI model</SectionLabel>
                <p className="text-xs text-gray-500 mb-3 -mt-2">
                  Choose which AI powers keyword planning, research, and content generation for this website. You can
                  change this later from the project's connections page.
                </p>
                <SegmentedControl options={aiProviderOptions} value={aiProvider} onChange={handleSelectAiProvider} disabled={submitting} />
                {aiProvider === 'openai' && <p className="text-xs text-success mt-2.5">Recommended for current testing.</p>}
                {aiProvider === 'claude' && (
                  <p className="text-xs text-warning mt-2.5">
                    Currently unavailable — the connected Anthropic account has no API credits. You can still select
                    it; generation will fail until credits are restored.
                  </p>
                )}
                {selectedProviderEntry?.models?.length > 1 && (
                  <div className="max-w-xs mt-3">
                    <Field as="select" label="Model" value={aiModel} onChange={(e) => setAiModel(e.target.value)} disabled={submitting}>
                      {selectedProviderEntry.models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label} — {m.description}
                        </option>
                      ))}
                    </Field>
                  </div>
                )}
              </div>

              <div className="border-t border-gray-100 pt-6">
                <div className="flex items-center justify-between mb-3">
                  <SectionLabel icon={Rocket}>Publishing method</SectionLabel>
                  <ConnectionBadge state={connectionState} />
                </div>
                <p className="text-xs text-gray-500 mb-3 -mt-2">
                  Pick exactly one destination. Only its credentials are needed — nothing else is required.
                </p>
                <SegmentedControl options={PUBLISH_METHOD_OPTIONS} value={publishMethod} onChange={handleSelectMethod} disabled={submitting} />

                <div className="mt-4">
                  {publishMethod === 'github' && (
                    <div>
                      <div className="flex items-center gap-2 mb-3">
                        <GitBranch className="w-4 h-4 text-gray-700" />
                        <span className="text-xs text-gray-500">
                          Where generated pages get committed. Connect a repository you have write access to — we
                          verify access when you click Analyze, before anything is saved.
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <Field noAutofill
                            label="Repository owner / org"
                            placeholder="acme-inc"
                            value={owner}
                            onChange={(e) => {
                              setOwner(e.target.value);
                              if (fieldErrors.owner) setFieldErrors((f) => ({ ...f, owner: '' }));
                            }}
                            disabled={submitting}
                          />
                          <InlineError>{fieldErrors.owner}</InlineError>
                        </div>
                        <div>
                          <Field noAutofill
                            label="Repository name"
                            placeholder="acme-website"
                            value={repo}
                            onChange={(e) => {
                              setRepo(e.target.value);
                              if (fieldErrors.repo) setFieldErrors((f) => ({ ...f, repo: '' }));
                            }}
                            disabled={submitting}
                          />
                          <InlineError>{fieldErrors.repo}</InlineError>
                        </div>
                      </div>

                      <div className="mt-3">
                        <Field noAutofill
                          label="Branch (optional)"
                          placeholder="main"
                          value={branch}
                          onChange={(e) => setBranch(e.target.value)}
                          disabled={submitting}
                          helperText="Leave blank to use the repository's default branch."
                        />
                      </div>

                      <div className="mt-3">
                        <Field noAutofill
                          label="PSEO Output Folder (Optional)"
                          placeholder="pseo-pages"
                          name="pseo-output-folder"
                          autoComplete="off"
                          value={pseoOutputFolder}
                          onChange={(e) => setPseoOutputFolder(e.target.value)}
                          disabled={submitting}
                          helperText="Usually leave this EMPTY — we pick a folder your site already shows. Only fill it if a developer gave you a folder (e.g. pseo-pages). Never type the repository name here."
                        />
                      </div>

                      <div className="mt-3">
                        <Field
                          label="GitHub personal access token"
                          secret
                          placeholder="ghp_…"
                          value={githubToken}
                          onChange={(e) => {
                            setGithubToken(e.target.value);
                            if (fieldErrors.token) setFieldErrors((f) => ({ ...f, token: '' }));
                          }}
                          disabled={submitting}
                          helperText="Needs Contents: Read and write on this repository. Stored encrypted, never shown again."
                        />
                        <InlineError>{fieldErrors.token}</InlineError>
                      </div>
                      <p className="flex items-center gap-1.5 text-xs text-gray-400 mt-3">
                        <KeyRound className="w-3.5 h-3.5" /> Your token is encrypted on our server and is never sent
                        back to any browser once saved.
                      </p>
                    </div>
                  )}

                  {publishMethod !== 'github' && (
                    <div>
                      <div className="flex items-center gap-2 mb-3">
                        <Server className="w-4 h-4 text-gray-700" />
                        <span className="text-xs text-gray-500">
                          Pages are generated and published directly to this destination — connect the account you
                          want them to go live on.
                        </span>
                      </div>
                      <DeploymentMethodFields
                        method={publishMethod}
                        onMethodChange={setPublishMethod}
                        forms={deployForms}
                        onFieldChange={handleDeployFieldChange}
                        disabled={submitting}
                        showMethodPicker={false}
                      />
                      <p className="flex items-center gap-1.5 text-xs text-gray-400 mt-3">
                        <KeyRound className="w-3.5 h-3.5" /> Your credentials are encrypted on our server and are never
                        sent back to any browser once saved.
                      </p>
                    </div>
                  )}
                  {fieldErrors.method && <p className="text-xs text-danger mt-2">{fieldErrors.method}</p>}
                </div>
              </div>

              <div className="border-t border-gray-100 pt-6 max-w-[12rem]">
                {/* Typed keywords make one page each; the count is only for AI-planned keywords. */}
                <Field
                  as="select"
                  label={countTypedKeywords(keywordInput) && aiSuggest ? 'AI keywords to add' : 'Number of pages to generate'}
                  value={aiPlansKeywords(keywordInput, aiSuggest) ? pagesToGenerate : Math.min(countTypedKeywords(keywordInput), 20) || 1}
                  onChange={(e) => setPagesToGenerate(Number(e.target.value))}
                  disabled={submitting || !aiPlansKeywords(keywordInput, aiSuggest)}
                >
                  {PAGE_COUNT_VALUES.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </Field>
                <p className="text-xs text-gray-400 mt-1.5 leading-relaxed">
                  Pages publish one at a time — each one confirmed live before the next starts. If a page fails, it's
                  marked with the reason and the run continues with the rest.
                </p>
              </div>

              {status === 'error' && serverError && <Alert tone="danger">{serverError}</Alert>}

              <Button type="submit" size="lg" loading={status === 'loading'} disabled={submitting || countTypedKeywords(keywordInput) > 20} fullWidth>
                {status === 'loading' ? 'Analyzing…' : 'Analyze Website'}
              </Button>

              {status === 'loading' && (
                <p className="text-xs text-gray-400 text-center">
                  Verifying your connection, then starting page generation — this page will move on automatically.
                </p>
              )}
            </form>
          </Card>
        </div>
      </main>
    </PseoAgentLayout>
  );
}
