import { useEffect, useState } from 'react';
import { useParams, useLocation, useNavigate, Link } from 'react-router-dom';
import { Loader2, CheckSquare, Square, Pencil, Trash2, Plus, ChevronDown, ChevronRight, ListChecks, ArrowLeft } from 'lucide-react';
import { fetchProjects, fetchPseoPlans, updatePseoEntry, addPseoEntry, removePseoEntry, finalizeKeywordsPseo, estimateCredits } from '../api.js';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import Badge from '../components/ui/Badge.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import Alert, { InlineError } from '../components/ui/Alert.jsx';
import { readSavedSelection, writeSavedSelection, statsChargeNote } from '../lib/contentPreferences.js';

// The MANDATORY keyword-review gate — no page is ever generated or
// published without the user explicitly finalizing a keyword list here
// first. Reached from PseoAgentSetup.jsx's "Analyze Website" submit, seeded
// via router state for an instant first render; falls back to re-fetching
// via fetchPseoPlans() (the plan/entries are already real, persisted rows —
// generation_status='idle' — the moment /analyze-and-run returns) if that
// state is missing, e.g. after a page reload.

function EntryRow({ entry, selected, onToggle, onSave, onRemove, savingId, removingId, rowError }) {
  const [editing, setEditing] = useState(false);
  const [keyword, setKeyword] = useState(entry.keyword || '');
  const [topic, setTopic] = useState(entry.topic || '');
  const [expanded, setExpanded] = useState(false);
  const hasNotes = entry.seo_notes || entry.geo_notes || entry.aeo_notes;
  const saving = savingId === entry.id;
  const removing = removingId === entry.id;

  async function handleSave() {
    await onSave(entry.id, { keyword: keyword.trim(), topic: topic.trim() || null });
    setEditing(false);
  }

  return (
    <div className={`py-3.5 border-b border-gray-100 last:border-0 transition-colors ${selected ? '' : 'opacity-60'}`}>
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={() => onToggle(entry.id)}
          className="mt-0.5 text-accent hover:text-accent-hover shrink-0"
          aria-label={selected ? 'Deselect keyword' : 'Select keyword'}
        >
          {selected ? <CheckSquare className="w-5 h-5" /> : <Square className="w-5 h-5 text-gray-300" />}
        </button>

        <div className="min-w-0 flex-1">
          {editing ? (
            <div className="space-y-2">
              <Field label="Keyword" value={keyword} onChange={(e) => setKeyword(e.target.value)} disabled={saving} />
              <Field label="Topic (optional)" value={topic} onChange={(e) => setTopic(e.target.value)} disabled={saving} />
              <div className="flex items-center gap-2">
                <Button size="sm" loading={saving} onClick={handleSave} disabled={!keyword.trim()}>
                  Save
                </Button>
                <Button size="sm" variant="secondary" disabled={saving} onClick={() => setEditing(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-1.5 flex-wrap">
                <p className={`text-sm font-medium truncate ${selected ? 'text-gray-900' : 'text-gray-400 line-through'}`}>{entry.keyword}</p>
                {entry.page_type && <Badge tone="neutral">{entry.page_type}</Badge>}
                {/* A typed keyword close to another one: flagged, never removed (server typedKeywords.js). */}
                {entry.flag && (
                  <span title={`Similar to "${entry.flag.similarTo}"`}>
                    <Badge tone="running">{entry.flag.reason === 'similar-in-project' ? 'Similar to an existing page' : 'Similar to another keyword'}</Badge>
                  </span>
                )}
              </div>
              {entry.topic && <p className="text-xs text-gray-500 mt-0.5">{entry.topic}</p>}
            </>
          )}

          <InlineError>{rowError}</InlineError>

          {!editing && (
            <div className="flex items-center gap-4 mt-2 flex-wrap">
              <button type="button" onClick={() => setEditing(true)} className="inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-gray-900 transition-colors">
                <Pencil className="w-3.5 h-3.5" /> Edit
              </button>
              <button
                type="button"
                disabled={removing}
                onClick={() => onRemove(entry.id)}
                className="inline-flex items-center gap-1 text-xs font-medium text-danger hover:text-red-700 disabled:opacity-50 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" /> {removing ? 'Removing…' : 'Remove'}
              </button>
              {hasNotes && (
                <button
                  type="button"
                  onClick={() => setExpanded((v) => !v)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-gray-400 hover:text-gray-600 ml-auto transition-colors"
                >
                  {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />} Strategy notes
                </button>
              )}
            </div>
          )}

          {expanded && hasNotes && (
            <div className="mt-2.5 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs bg-gray-50 rounded-xl p-3.5">
              {entry.seo_notes && (
                <div>
                  <p className="font-semibold text-gray-600 mb-0.5">SEO</p>
                  <p className="text-gray-500 leading-relaxed">{entry.seo_notes}</p>
                </div>
              )}
              {entry.geo_notes && (
                <div>
                  <p className="font-semibold text-gray-600 mb-0.5">GEO</p>
                  <p className="text-gray-500 leading-relaxed">{entry.geo_notes}</p>
                </div>
              )}
              {entry.aeo_notes && (
                <div>
                  <p className="font-semibold text-gray-600 mb-0.5">AEO</p>
                  <p className="text-gray-500 leading-relaxed">{entry.aeo_notes}</p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const INPUT_TYPE_LABEL = {
  service_industry_location: 'Service + Industry/Location',
  problem_solution_question: 'Problem / Question / Intent',
};

function sessionStorageOrNull() {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export default function PseoAgentReview() {
  const { id: projectId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();

  const [companyName, setCompanyName] = useState(location.state?.project?.company_name || '');
  const [plan, setPlan] = useState(location.state?.plan || null);
  const [entries, setEntries] = useState(location.state?.entries || null); // null = still loading
  const [inputAnalysis] = useState(location.state?.inputAnalysis || null);
  // Selection survives going back to Content Preferences and returning
  // (sessionStorage, per plan); defaults to every candidate.
  const [selectedIds, setSelectedIds] = useState(() => {
    const ids = (location.state?.entries || []).map((e) => e.id);
    const saved = location.state?.plan ? readSavedSelection(sessionStorageOrNull(), location.state.plan.id, ids) : null;
    return new Set(saved || ids);
  });
  const [loadError, setLoadError] = useState('');

  const [savingId, setSavingId] = useState(null);
  const [removingId, setRemovingId] = useState(null);
  const [rowErrors, setRowErrors] = useState({});
  const [addKeyword, setAddKeyword] = useState('');
  const [addTopic, setAddTopic] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState('');
  const [finalizing, setFinalizing] = useState(false);
  const [finalizeError, setFinalizeError] = useState('');
  const [credits, setCredits] = useState(null);
  useEffect(() => {
    if (!selectedIds.size) return setCredits(null);
    let cancelled = false;
    estimateCredits(projectId, { pages: selectedIds.size })
      .then((c) => !cancelled && setCredits(c))
      .catch(() => !cancelled && setCredits(null));
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedIds.size]);

  // Refresh-safe fallback: router state is only present right after
  // navigating from PseoAgentSetup.jsx — a reload (or a direct link) has
  // none, so re-fetch the same, already-persisted candidates instead of
  // showing a blank page.
  useEffect(() => {
    if (entries !== null) return;
    let cancelled = false;
    (async () => {
      try {
        const [plans, projects] = await Promise.all([fetchPseoPlans(projectId), fetchProjects()]);
        if (cancelled) return;
        const project = (projects || []).find((p) => p.id === projectId);
        if (project) setCompanyName(project.company_name);
        // The plan still awaiting review is the one whose entries are all
        // still 'idle' — a finalized plan's entries have already moved on
        // to 'queued'/further, so this can't be confused with one already
        // in progress or complete.
        const reviewPlan = [...(plans || [])].reverse().find((p) => (p.entries || []).length && p.entries.every((e) => e.generation_status === 'idle'));
        if (!reviewPlan) {
          setLoadError('No keywords are currently awaiting review for this project.');
          return;
        }
        setPlan(reviewPlan);
        setEntries(reviewPlan.entries);
        const ids = reviewPlan.entries.map((e) => e.id);
        setSelectedIds(new Set(readSavedSelection(sessionStorageOrNull(), reviewPlan.id, ids) || ids));
      } catch (err) {
        if (!cancelled) setLoadError(err.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, entries]);

  useEffect(() => {
    if (plan?.id && entries) writeSavedSelection(sessionStorageOrNull(), plan.id, selectedIds);
  }, [plan, entries, selectedIds]);

  function toggleSelected(entryId) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }

  function selectAll() {
    setSelectedIds(new Set((entries || []).map((e) => e.id)));
  }
  function selectNone() {
    setSelectedIds(new Set());
  }

  async function handleSaveEntry(entryId, fields) {
    setSavingId(entryId);
    setRowErrors((prev) => ({ ...prev, [entryId]: '' }));
    try {
      const updated = await updatePseoEntry(entryId, fields);
      setEntries((prev) => prev.map((e) => (e.id === entryId ? updated : e)));
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [entryId]: err.message }));
    } finally {
      setSavingId(null);
    }
  }

  async function handleRemoveEntry(entryId) {
    setRemovingId(entryId);
    setRowErrors((prev) => ({ ...prev, [entryId]: '' }));
    try {
      await removePseoEntry(entryId);
      setEntries((prev) => prev.filter((e) => e.id !== entryId));
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(entryId);
        return next;
      });
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [entryId]: err.message }));
    } finally {
      setRemovingId(null);
    }
  }

  async function handleAddKeyword(e) {
    e.preventDefault();
    if (!addKeyword.trim() || !plan) return;
    setAdding(true);
    setAddError('');
    try {
      const inserted = await addPseoEntry({ projectId, planId: plan.id, keyword: addKeyword.trim(), topic: addTopic.trim() });
      setEntries((prev) => [...(prev || []), inserted]);
      setSelectedIds((prev) => new Set([...prev, inserted.id]));
      setAddKeyword('');
      setAddTopic('');
    } catch (err) {
      setAddError(err.message);
    } finally {
      setAdding(false);
    }
  }

  async function handleFinalize() {
    if (!plan || !selectedIds.size) return;
    setFinalizing(true);
    setFinalizeError('');
    try {
      await finalizeKeywordsPseo({ projectId, planId: plan.id, entryIds: [...selectedIds] });
      navigate(`/projects/${projectId}`, { state: { warnings: location.state?.warnings || [] } });
    } catch (err) {
      setFinalizeError(err.message);
      setFinalizing(false);
    }
  }

  if (loadError && !entries) {
    return (
      <PseoAgentLayout>
        <main className="px-4 py-10">
          <div className="max-w-2xl mx-auto">
            <Card padding="lg">
              <Alert tone="danger">{loadError}</Alert>
            </Card>
          </div>
        </main>
      </PseoAgentLayout>
    );
  }

  if (!entries) {
    return (
      <PseoAgentLayout>
        <main className="px-4 py-10">
          <div className="max-w-2xl mx-auto space-y-4">
            <Skeleton className="h-8 w-40" />
            <Skeleton className="h-64 w-full" />
          </div>
        </main>
      </PseoAgentLayout>
    );
  }

  const selectedCount = selectedIds.size;
  // Credits for the selected pages, worked out by the server from the
  // project's saved Content Preferences (server/routes/credits.js).
  const notEnoughCredits = Boolean(credits && credits.mode === 'enforce' && !credits.isInternal && credits.total > credits.available);

  return (
    <PseoAgentLayout>
      <main className="px-4 py-10">
        <div className="max-w-2xl mx-auto space-y-5">
          <Card padding="lg">
            <div className="flex items-center gap-2 mb-1.5">
              <span className="flex w-8 h-8 items-center justify-center rounded-lg bg-accent-soft">
                <ListChecks className="w-4 h-4 text-accent" />
              </span>
              <h1 className="text-xl font-bold text-gray-900 tracking-tight">Review Keywords</h1>
            </div>
            {companyName && <p className="text-sm text-gray-500 mb-1 pl-10">{companyName}</p>}
            <p className="text-xs mb-2 pl-10">
              <Link to={`/projects/${projectId}/preferences`} state={location.state} className="inline-flex items-center gap-1 text-accent hover:text-accent-hover font-medium">
                <ArrowLeft className="w-3.5 h-3.5" /> Content preferences
              </Link>
            </p>
            {inputAnalysis?.type && (
              <p className="text-xs text-gray-400 mb-3 pl-10">
                Input type: <span className="font-medium text-gray-600">{INPUT_TYPE_LABEL[inputAnalysis.type] || inputAnalysis.type}</span>
              </p>
            )}
            <p className="text-sm text-gray-500 leading-relaxed pl-10">
              These are candidate keyword opportunities — nothing has been generated or published yet. Select, edit, add,
              or remove keywords below, then finalize your list to start generating pages, one at a time.
            </p>
          </Card>

          <Card>
            <div className="flex items-center justify-between mb-1">
              <h2 className="text-sm font-semibold text-gray-900">Candidate keywords ({entries.length})</h2>
              <div className="flex items-center gap-3 text-xs">
                <button type="button" onClick={selectAll} className="text-accent hover:text-accent-hover font-medium transition-colors">
                  Select all
                </button>
                <button type="button" onClick={selectNone} className="text-gray-400 hover:text-gray-600 font-medium transition-colors">
                  Select none
                </button>
              </div>
            </div>

            {entries.length === 0 ? (
              <p className="text-sm text-gray-400 py-4">No candidate keywords — add one below.</p>
            ) : (
              <div>
                {entries.map((entry) => (
                  <EntryRow
                    key={entry.id}
                    entry={entry}
                    selected={selectedIds.has(entry.id)}
                    onToggle={toggleSelected}
                    onSave={handleSaveEntry}
                    onRemove={handleRemoveEntry}
                    savingId={savingId}
                    removingId={removingId}
                    rowError={rowErrors[entry.id]}
                  />
                ))}
              </div>
            )}

            <form onSubmit={handleAddKeyword} className="mt-4 pt-4 border-t border-gray-100 space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <Field label="Add a keyword" placeholder="e.g. B2B lead generation for manufacturers in Pune" value={addKeyword} onChange={(e) => setAddKeyword(e.target.value)} disabled={adding} />
                <Field label="Topic (optional)" value={addTopic} onChange={(e) => setAddTopic(e.target.value)} disabled={adding} />
              </div>
              {addError && <p className="text-xs text-danger">{addError}</p>}
              <Button type="submit" size="sm" variant="secondary" loading={adding} disabled={!addKeyword.trim()}>
                <Plus className="w-3.5 h-3.5" /> Add Keyword
              </Button>
            </form>
          </Card>

          <Card padding="lg" className="text-center">
            <p className="text-sm text-gray-500 mb-3">
              Selected: <span className="font-semibold text-gray-900">{selectedCount}</span> of {entries.length}
            </p>
            {credits && (
              <div className="text-sm text-gray-600 mb-3">
                <p>
                  Credits: <span className="tabular-nums">{credits.pages} page(s) × {credits.perPage}</span> ={' '}
                  <span className="font-semibold text-gray-900 tabular-nums">{credits.total}</span> · Available{' '}
                  <span className="tabular-nums">{credits.available}</span>
                </p>
                <p className="text-xs text-gray-400 mt-0.5">{credits.breakdown.map((b) => `${b.label} ${b.credits}`).join(' + ')} per page</p>
                {statsChargeNote(credits) && <p className="text-xs text-gray-400 mt-0.5">{statsChargeNote(credits)}</p>}
                {notEnoughCredits && <p className="text-sm text-danger mt-1">Not enough credits for {credits.pages} page(s). Select fewer pages or ask an admin for credits.</p>}
              </div>
            )}
            <Button size="lg" fullWidth loading={finalizing} disabled={!selectedCount || notEnoughCredits} onClick={handleFinalize}>
              {finalizing ? 'Starting…' : 'Finalize Keywords'}
            </Button>
            {!selectedCount && <p className="text-xs text-gray-400 mt-2">Select at least one keyword to continue.</p>}
            {finalizeError && <p className="text-sm text-danger mt-2">{finalizeError}</p>}
            {finalizing && (
              <p className="text-xs text-gray-400 mt-2 flex items-center justify-center gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Starting generation for {selectedCount} page(s)…
              </p>
            )}
          </Card>
        </div>
      </main>
    </PseoAgentLayout>
  );
}
