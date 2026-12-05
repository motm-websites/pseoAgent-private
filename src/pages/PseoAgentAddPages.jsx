import { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, FilePlus2, Sparkles, Info } from 'lucide-react';
import { fetchProjects, fetchAiConfig, updateProjectAiConfig, planNextPseoBatch } from '../api.js';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import Alert from '../components/ui/Alert.jsx';
import SectionLabel from '../components/ui/SectionLabel.jsx';
import SegmentedControl from '../components/ui/SegmentedControl.jsx';

// Real max enforced server-side (pseoRoutes.js's POST /plans, same clamp as
// POST /analyze-and-run) — the dropdown never offers a value the backend
// would silently clamp down.
const MAX_PAGES = 20;
const PAGE_COUNT_VALUES = Array.from({ length: MAX_PAGES }, (_, i) => i + 1);

// "Existing Project -> Create New Page": the SECOND, lightweight entry point
// into the PSEO pipeline, for a project that's already set up. Deliberately
// asks for nothing about publishing — no method picker, no GitHub/VPS/
// WordPress fields, no credentials, no domain. Those already belong to this
// project (its already-verified lpb_pseo_publish_targets rows) and are
// reused automatically the moment this batch is finalized and published.
//
// From here on this is the EXACT SAME pipeline Mode 1 (PseoAgentSetup.jsx)
// already uses, just entered with an existing projectId instead of a new
// one: POST /plans (keyword generation when no keywords given, via the same
// analyzeUserInput()/gap-analysis branch analyze-and-run itself uses) ->
// the mandatory keyword-review gate (PseoAgentReview.jsx, unmodified) ->
// POST /finalize-keywords -> the existing sequential generate/validate/
// publish/verify engine (unmodified), which resolves this project's
// already-connected publish target on its own — nothing new is wired up
// here. POST /analyze-and-run (Mode 1) is never called and never touched.
export default function PseoAgentAddPages() {
  const { id: projectId } = useParams();
  const navigate = useNavigate();

  const [project, setProject] = useState(null); // null = loading
  const [loadError, setLoadError] = useState('');

  const [keywordInput, setKeywordInput] = useState('');
  const [pagesToGenerate, setPagesToGenerate] = useState(5);

  // Pre-filled from the project's own already-saved ai_provider/ai_model
  // (GET /api/projects already returns these — no new backend field
  // needed) so the selector shows what will actually be used if the user
  // changes nothing, not a fresh, possibly-different default.
  const [aiProviders, setAiProviders] = useState([]);
  const [aiProvider, setAiProvider] = useState('');
  const [aiModel, setAiModel] = useState('');
  const [originalAiProvider, setOriginalAiProvider] = useState('');
  const [originalAiModel, setOriginalAiModel] = useState('');

  const [status, setStatus] = useState('idle'); // idle | loading | error
  const [serverError, setServerError] = useState('');

  useEffect(() => {
    let cancelled = false;
    Promise.all([fetchProjects(), fetchAiConfig().catch(() => ({ providers: [] }))])
      .then(([projects, aiConfigResult]) => {
        if (cancelled) return;
        const found = (projects || []).find((p) => p.id === projectId);
        if (!found) {
          setLoadError('Project not found.');
          return;
        }
        setProject(found);
        setAiProviders(aiConfigResult.providers || []);
        const provider = found.ai_provider || (aiConfigResult.providers || [])[0]?.id || 'openai';
        const providerEntry = (aiConfigResult.providers || []).find((p) => p.id === provider);
        const model = found.ai_model || providerEntry?.models?.[0]?.id || '';
        setAiProvider(provider);
        setAiModel(model);
        setOriginalAiProvider(provider);
        setOriginalAiModel(model);
      })
      .catch((err) => !cancelled && setLoadError(err.message));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  function handleSelectAiProvider(providerId) {
    setAiProvider(providerId);
    const entry = aiProviders.find((p) => p.id === providerId);
    setAiModel(entry?.models?.[0]?.id || '');
  }
  const selectedProviderEntry = aiProviders.find((p) => p.id === aiProvider);
  const aiProviderOptions = aiProviders.map((p) => ({ value: p.id, label: p.label, dot: p.keyConfigured ? 'bg-emerald-400' : 'bg-gray-300' }));
  const modelChanged = aiProvider !== originalAiProvider || aiModel !== originalAiModel;

  const submitting = status === 'loading';

  async function handleSubmit(e) {
    e.preventDefault();
    if (submitting) return;

    setServerError('');
    setStatus('loading');
    try {
      // Changing the model here is a permanent, project-level setting
      // (PATCH /projects/:id/ai-config), not scoped to just this batch —
      // every future generation for this project uses it too. Only written
      // if the user actually changed the pre-filled selection.
      if (modelChanged) {
        await updateProjectAiConfig(projectId, { aiProvider, aiModel });
      }

      const result = await planNextPseoBatch({
        projectId,
        keywordInput: keywordInput.trim() || undefined,
        pagesToGenerate,
      });

      // Same order as a new setup: Content Preferences (pre-filled with this
      // project's saved preferences) → keyword review → finalize. Nothing
      // generates or publishes until the user finalizes their selection.
      navigate(`/projects/${projectId}/preferences`, {
        state: { project, plan: result.plan, entries: result.entries },
      });
    } catch (err) {
      setServerError(err.message);
      setStatus('error');
    }
  }

  if (loadError) {
    return (
      <PseoAgentLayout>
        <main className="px-4 py-10">
          <div className="max-w-xl mx-auto">
            <Alert tone="danger">{loadError}</Alert>
            <Link to="/" className="inline-flex items-center gap-1.5 text-sm text-accent hover:text-accent-hover mt-4 transition-colors">
              <ArrowLeft className="w-4 h-4" /> Back to dashboard
            </Link>
          </div>
        </main>
      </PseoAgentLayout>
    );
  }

  return (
    <PseoAgentLayout project={project} activeTab="activity" showNewLink={false}>
      <main className="px-4 py-10">
        <div className="max-w-xl mx-auto">
          <Link
            to={`/projects/${projectId}`}
            className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-900 mb-5 transition-colors"
          >
            <ArrowLeft className="w-4 h-4" /> Back to workflow
          </Link>

          <Card padding="lg">
            <div className="flex items-center gap-2 mb-1.5">
              <span className="flex w-8 h-8 items-center justify-center rounded-lg bg-accent-soft">
                <FilePlus2 className="w-4 h-4 text-accent" />
              </span>
              <h1 className="text-xl font-bold text-gray-900 tracking-tight">Create new pages</h1>
            </div>
            {project === null ? (
              <Skeleton className="h-4 w-40 mb-8" />
            ) : (
              <p className="text-sm text-gray-500 mb-8 leading-relaxed">
                For <span className="font-medium text-gray-700">{project.company_name}</span>. Publishing is already
                connected for this website — these pages will go through the exact same generate → validate →
                publish → verify pipeline and publish automatically using that existing connection.
              </p>
            )}

            <form onSubmit={handleSubmit} className="space-y-7" noValidate>
              <Field
                label="Keyword / topic (optional)"
                placeholder='e.g. "lead generation for manufacturing in Pune" or "how to grow a business"'
                value={keywordInput}
                onChange={(e) => setKeywordInput(e.target.value)}
                disabled={submitting || project === null}
                helperText="Leave blank to use automatic keyword discovery from your site, exactly like a new project's setup. Either way, you review and finalize the keywords before anything is generated."
              />

              <div className="border-t border-gray-100 pt-6">
                <SectionLabel icon={Sparkles}>AI model</SectionLabel>
                <p className="text-xs text-gray-500 mb-3 -mt-2">Powers keyword planning, research, and content generation.</p>
                {project === null ? (
                  <Skeleton className="h-9 w-full" />
                ) : (
                  <>
                    <SegmentedControl options={aiProviderOptions} value={aiProvider} onChange={handleSelectAiProvider} disabled={submitting} />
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
                    {/* Explicit, unmissable notice: this is a permanent,
                        project-level setting (PATCH /projects/:id/ai-config),
                        not scoped to just this batch of pages. */}
                    <p className="flex items-start gap-1.5 text-xs text-amber-700 bg-warning-soft border border-amber-200 rounded-lg px-2.5 py-2 mt-3">
                      <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      Changing the model here updates this project's default AI model for all future page generations
                      too, not just this batch.
                    </p>
                  </>
                )}
              </div>

              <div className="border-t border-gray-100 pt-6 max-w-[12rem]">
                <Field
                  as="select"
                  label="Number of pages"
                  value={pagesToGenerate}
                  onChange={(e) => setPagesToGenerate(Number(e.target.value))}
                  disabled={submitting || project === null}
                >
                  {PAGE_COUNT_VALUES.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </Field>
                <p className="text-xs text-gray-400 mt-1.5">
                  Pages publish one at a time — each one confirmed live before the next starts.
                </p>
                <p className="text-xs text-gray-500 mt-1.5">
                  Need more than {MAX_PAGES}?{' '}
                  <Link to={`/projects/${projectId}/automated-pages`} className="text-accent hover:text-accent-hover font-medium">
                    Use Automated pages
                  </Link>
                </p>
              </div>

              {status === 'error' && serverError && <Alert tone="danger">{serverError}</Alert>}

              <Button type="submit" size="lg" loading={submitting} disabled={submitting || project === null} fullWidth>
                {submitting ? 'Planning…' : 'Create Pages'}
              </Button>
            </form>
          </Card>
        </div>
      </main>
    </PseoAgentLayout>
  );
}
