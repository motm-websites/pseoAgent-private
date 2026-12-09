import { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, FilePlus2 } from 'lucide-react';
import { fetchProjects, planNextPseoBatch } from '../api.js';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import Alert from '../components/ui/Alert.jsx';
import AiModelPicker, { useAiModelChoice } from '../components/pseo-agent/AiModelPicker.jsx';
import KeywordsInput, { aiPlansKeywords, countTypedKeywords } from '../components/pseo-agent/KeywordsInput.jsx';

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
  const [aiSuggest, setAiSuggest] = useState(false);
  const [pagesToGenerate, setPagesToGenerate] = useState(5);

  // Pre-filled from the project's saved ai_provider/ai_model (shared with
  // "Automated pages", AiModelPicker.jsx).
  const aiChoice = useAiModelChoice(project);

  const [status, setStatus] = useState('idle'); // idle | loading | error
  const [serverError, setServerError] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetchProjects()
      .then((projects) => {
        if (cancelled) return;
        const found = (projects || []).find((p) => p.id === projectId);
        if (!found) setLoadError('Project not found.');
        else setProject(found);
      })
      .catch((err) => !cancelled && setLoadError(err.message));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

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
      await aiChoice.save();

      const result = await planNextPseoBatch({
        projectId,
        keywordInput: keywordInput.trim() || undefined,
        pagesToGenerate,
        aiSuggest,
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
              <KeywordsInput value={keywordInput} onChange={setKeywordInput} aiSuggest={aiSuggest} onAiSuggestChange={setAiSuggest} disabled={submitting || project === null} max={MAX_PAGES} />

              <div className="border-t border-gray-100 pt-6">
                <AiModelPicker choice={aiChoice} disabled={submitting} />
              </div>

              <div className="border-t border-gray-100 pt-6 max-w-[12rem]">
                {/* Typed keywords make one page each; the count is only for AI-planned keywords. */}
                <Field
                  as="select"
                  label={countTypedKeywords(keywordInput) && aiSuggest ? 'AI keywords to add' : 'Number of pages'}
                  value={aiPlansKeywords(keywordInput, aiSuggest) ? pagesToGenerate : Math.min(countTypedKeywords(keywordInput), MAX_PAGES) || 1}
                  onChange={(e) => setPagesToGenerate(Number(e.target.value))}
                  disabled={submitting || project === null || !aiPlansKeywords(keywordInput, aiSuggest)}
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

              <Button type="submit" size="lg" loading={submitting} disabled={submitting || project === null || countTypedKeywords(keywordInput) > MAX_PAGES} fullWidth>
                {submitting ? 'Planning…' : 'Create Pages'}
              </Button>
            </form>
          </Card>
        </div>
      </main>
    </PseoAgentLayout>
  );
}
