import { useState, useEffect, useRef, useMemo } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, Layers, Upload, Sparkles, Trash2, Plus, Loader2, ChevronDown, ChevronUp } from 'lucide-react';
import { fetchProjects, prepareBulkKeywords, getBulkPrepareJob, startBulkPages } from '../api.js';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import Alert from '../components/ui/Alert.jsx';
import Badge from '../components/ui/Badge.jsx';

// "Automated pages": bulk page generation (up to MAX_KEYWORDS in one go,
// vs. 20 in "Create new pages"). Two ways to get keywords: upload a file, or
// let the AI research them. The user reviews and edits the list, then
// Generate saves it as a new plan and starts the existing one-page-at-a-time
// run (server/pseo/bulkRoutes.js). The normal flows are not changed.

const MAX_KEYWORDS = 200;
const RESEARCH_COUNTS = [25, 50, 100, 150, 200];
const ACCEPT = '.csv,.xlsx,.docx,.txt';
const POLL_MS = 3000;

const REMOVED_REASON = {
  duplicate: 'exact duplicate of',
  'near-duplicate': 'too similar to',
  'already-in-project': 'already in this project as',
};

let rowSeq = 0;
const toRow = (k) => ({ ...k, rowId: ++rowSeq });

function RelevanceBadge({ row }) {
  if (row.edited) return <Badge tone="neutral">Edited</Badge>;
  if (row.relevance == null) return null;
  if (row.relevance >= 7) return <Badge tone="live">Good fit</Badge>;
  if (row.relevance >= 5) return <Badge tone="neutral">OK fit</Badge>;
  return (
    <span title={row.relevanceNote || ''}>
      <Badge tone="failed">May not fit</Badge>
    </span>
  );
}

export default function PseoAgentAutomatedPages() {
  const { id: projectId } = useParams();
  const navigate = useNavigate();

  const [project, setProject] = useState(null);
  const [loadError, setLoadError] = useState('');

  const [step, setStep] = useState('choose'); // choose | preparing | review
  const [file, setFile] = useState(null);
  const [count, setCount] = useState(100);
  const [jobStep, setJobStep] = useState('');
  const [error, setError] = useState('');

  const [rows, setRows] = useState([]);
  const [removed, setRemoved] = useState([]);
  const [warnings, setWarnings] = useState([]);
  const [showRemoved, setShowRemoved] = useState(false);
  const [newKeyword, setNewKeyword] = useState('');
  const [starting, setStarting] = useState(false);

  const pollRef = useRef(null);
  const fileInputRef = useRef(null);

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
      clearTimeout(pollRef.current);
    };
  }, [projectId]);

  function pollJob(jobId) {
    pollRef.current = setTimeout(async () => {
      try {
        const job = await getBulkPrepareJob(jobId);
        if (job.status === 'running') {
          setJobStep(job.step || 'Working');
          pollJob(jobId);
          return;
        }
        if (job.status === 'failed') {
          setError(job.error || 'Something went wrong. Please try again.');
          setStep('choose');
          return;
        }
        setRows((job.result?.keywords || []).map(toRow));
        setRemoved(job.result?.removed || []);
        setWarnings(job.result?.warnings || []);
        setStep('review');
      } catch (err) {
        setError(err.message);
        setStep('choose');
      }
    }, POLL_MS);
  }

  async function begin(withFile) {
    setError('');
    setStep('preparing');
    setJobStep(withFile ? 'Reading your file' : 'Researching your site and the web');
    try {
      const { jobId } = await prepareBulkKeywords({ projectId, file: withFile ? file : null, count: withFile ? undefined : count });
      pollJob(jobId);
    } catch (err) {
      setError(err.message);
      setStep('choose');
    }
  }

  // Exact duplicates inside the list as edited (the server also re-checks
  // near-duplicates when Generate is clicked).
  const duplicateIds = useMemo(() => {
    const seen = new Map();
    const dupes = new Set();
    for (const r of rows) {
      const key = r.keyword.trim().toLowerCase();
      if (!key) continue;
      if (seen.has(key)) dupes.add(r.rowId);
      else seen.set(key, r.rowId);
    }
    return dupes;
  }, [rows]);

  const usable = rows.filter((r) => r.keyword.trim() && !duplicateIds.has(r.rowId));
  const flaggedCount = rows.filter((r) => !r.edited && r.relevance != null && r.relevance < 5).length;
  const overLimit = usable.length > MAX_KEYWORDS;

  function editRow(rowId, keyword) {
    setRows((rs) => rs.map((r) => (r.rowId === rowId ? { ...r, keyword, edited: true, topic: null } : r)));
  }
  function removeRow(rowId) {
    setRows((rs) => rs.filter((r) => r.rowId !== rowId));
  }
  function removeFlagged() {
    setRows((rs) => rs.filter((r) => r.edited || r.relevance == null || r.relevance >= 5));
  }
  function addRow(e) {
    e.preventDefault();
    const keyword = newKeyword.trim();
    if (!keyword) return;
    setRows((rs) => [...rs, toRow({ keyword, edited: true })]);
    setNewKeyword('');
  }

  async function generate() {
    setError('');
    setStarting(true);
    try {
      await startBulkPages({
        projectId,
        keywords: usable.map((r) => ({ keyword: r.keyword.trim(), topic: r.topic || null, page_type: r.page_type || null })),
      });
      navigate(`/projects/${projectId}`);
    } catch (err) {
      setError(err.message);
      setStarting(false);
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
        <div className="max-w-3xl mx-auto">
          <Link to={`/projects/${projectId}`} className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-900 mb-5 transition-colors">
            <ArrowLeft className="w-4 h-4" /> Back to workflow
          </Link>

          <Card padding="lg">
            <div className="flex items-center gap-2 mb-1.5">
              <span className="flex w-8 h-8 items-center justify-center rounded-lg bg-accent-soft">
                <Layers className="w-4 h-4 text-accent" />
              </span>
              <h1 className="text-xl font-bold text-gray-900 tracking-tight">Automated pages</h1>
            </div>
            {project === null ? (
              <Skeleton className="h-4 w-40 mb-6" />
            ) : (
              <p className="text-sm text-gray-500 mb-6 leading-relaxed">
                Create many pages at once for <span className="font-medium text-gray-700">{project.company_name}</span> (up to{' '}
                {MAX_KEYWORDS}). Upload your own keywords, or let the AI find them. You review the list before anything is
                generated.
              </p>
            )}

            {error && (
              <Alert tone="danger" className="mb-5">
                {error}
              </Alert>
            )}

            {step === 'choose' && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="rounded-xl border border-gray-200 p-4 flex flex-col">
                  <div className="flex items-center gap-2 mb-1">
                    <Upload className="w-4 h-4 text-accent" />
                    <h2 className="text-sm font-semibold text-gray-900">Upload a keyword file</h2>
                  </div>
                  <p className="text-xs text-gray-500 mb-3">CSV, Excel (.xlsx), Word (.docx) or text (.txt). One keyword per line or per row.</p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={ACCEPT}
                    onChange={(e) => setFile(e.target.files?.[0] || null)}
                    className="text-xs text-gray-600 mb-3 file:mr-2 file:rounded-md file:border-0 file:bg-gray-100 file:px-2.5 file:py-1.5 file:text-xs file:font-medium"
                  />
                  <Button className="mt-auto" onClick={() => begin(true)} disabled={!file || project === null}>
                    Read keywords
                  </Button>
                </div>

                <div className="rounded-xl border border-gray-200 p-4 flex flex-col">
                  <div className="flex items-center gap-2 mb-1">
                    <Sparkles className="w-4 h-4 text-accent" />
                    <h2 className="text-sm font-semibold text-gray-900">No file? Let the AI find keywords</h2>
                  </div>
                  <p className="text-xs text-gray-500 mb-3">It reads your website and searches the web for keywords that fit what you offer. Takes a few minutes.</p>
                  <div className="max-w-[10rem] mb-3">
                    <Field as="select" label="How many" value={count} onChange={(e) => setCount(Number(e.target.value))}>
                      {RESEARCH_COUNTS.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </Field>
                  </div>
                  <Button className="mt-auto" onClick={() => begin(false)} disabled={project === null}>
                    Find keywords
                  </Button>
                </div>
              </div>
            )}

            {step === 'preparing' && (
              <div className="flex flex-col items-center text-center py-10">
                <Loader2 className="w-6 h-6 text-accent animate-spin mb-3" />
                <p className="text-sm font-medium text-gray-800">{jobStep || 'Working'}…</p>
                <p className="text-xs text-gray-400 mt-1">You can leave this page open. Research can take a few minutes.</p>
              </div>
            )}

            {step === 'review' && (
              <div>
                {warnings.map((w, i) => (
                  <Alert key={i} tone="warning" className="mb-3">
                    {w}
                  </Alert>
                ))}

                <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                  <p className="text-sm text-gray-700">
                    <span className="font-semibold">{usable.length}</span> keyword{usable.length === 1 ? '' : 's'} ready
                    {removed.length > 0 && (
                      <button type="button" onClick={() => setShowRemoved((v) => !v)} className="ml-2 text-xs text-accent hover:text-accent-hover inline-flex items-center gap-0.5">
                        {removed.length} duplicate{removed.length === 1 ? '' : 's'} removed {showRemoved ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                      </button>
                    )}
                  </p>
                  {flaggedCount > 0 && (
                    <Button variant="secondary" size="sm" onClick={removeFlagged}>
                      Remove {flaggedCount} that may not fit
                    </Button>
                  )}
                </div>

                {showRemoved && (
                  <ul className="mb-4 max-h-40 overflow-y-auto rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-500 space-y-1">
                    {removed.map((r, i) => (
                      <li key={i}>
                        <span className="text-gray-700">{r.keyword}</span>: {REMOVED_REASON[r.reason] || 'removed,'} "{r.similarTo}"
                      </li>
                    ))}
                  </ul>
                )}

                <div className="rounded-lg border border-gray-200 divide-y divide-gray-100 max-h-[28rem] overflow-y-auto">
                  {rows.map((r, i) => (
                    <div key={r.rowId} className="flex items-center gap-2 px-3 py-1.5">
                      <span className="w-7 text-right text-xs text-gray-400 shrink-0">{i + 1}</span>
                      <input
                        value={r.keyword}
                        onChange={(e) => editRow(r.rowId, e.target.value)}
                        className={`flex-1 min-w-0 text-sm rounded-md border-transparent hover:border-gray-200 focus:border-accent focus:ring-accent px-2 py-1 ${duplicateIds.has(r.rowId) ? 'text-gray-400 line-through' : 'text-gray-800'}`}
                      />
                      {duplicateIds.has(r.rowId) ? <Badge tone="running">Duplicate</Badge> : <RelevanceBadge row={r} />}
                      <button type="button" onClick={() => removeRow(r.rowId)} className="p-1 text-gray-300 hover:text-danger" aria-label={`Remove ${r.keyword}`}>
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                  {rows.length === 0 && <p className="text-sm text-gray-400 text-center py-6">No keywords. Add some below.</p>}
                </div>

                <form onSubmit={addRow} className="flex gap-2 mt-3">
                  <input
                    value={newKeyword}
                    onChange={(e) => setNewKeyword(e.target.value)}
                    placeholder="Add a keyword"
                    className="flex-1 text-sm rounded-lg border-gray-300 shadow-sm focus:border-accent focus:ring-accent"
                  />
                  <Button type="submit" variant="secondary" disabled={!newKeyword.trim()}>
                    <Plus className="w-4 h-4" /> Add
                  </Button>
                </form>

                {overLimit && (
                  <Alert tone="danger" className="mt-4">
                    At most {MAX_KEYWORDS} keywords per batch. Remove {usable.length - MAX_KEYWORDS} to continue.
                  </Alert>
                )}

                <p className="text-xs text-gray-500 mt-5">
                  Pages are made one at a time with the same quality checks and publishing as your other pages. 100 pages can take
                  several hours; you can close this page and follow progress on the workflow page. If a page fails, it is marked
                  failed and the next one starts.
                </p>

                <div className="flex flex-col-reverse sm:flex-row gap-2 mt-4">
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setStep('choose');
                      setRows([]);
                      setFile(null);
                    }}
                    disabled={starting}
                  >
                    Start over
                  </Button>
                  <Button className="sm:flex-1" size="lg" onClick={generate} loading={starting} disabled={starting || !usable.length || overLimit}>
                    {starting ? 'Starting…' : `Generate ${usable.length} page${usable.length === 1 ? '' : 's'}`}
                  </Button>
                </div>
              </div>
            )}
          </Card>
        </div>
      </main>
    </PseoAgentLayout>
  );
}
