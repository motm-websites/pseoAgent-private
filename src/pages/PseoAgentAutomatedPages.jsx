import { useState, useEffect, useRef, useMemo } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, Layers, Upload, Sparkles, Trash2, Plus, Loader2, ChevronDown, ChevronUp } from 'lucide-react';
import { fetchProjects, prepareBulkKeywords, getBulkPrepareJob, startBulkPages, startDripCampaign, fetchContentTypes } from '../api.js';
import ContentTypePicker, { ContentTypeChip } from '../components/pseo-agent/ContentTypePicker.jsx';
import SegmentedControl from '../components/ui/SegmentedControl.jsx';
import { formatHour } from '../lib/formatHour.js';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import Alert from '../components/ui/Alert.jsx';
import Badge from '../components/ui/Badge.jsx';
import AiModelPicker, { useAiModelChoice } from '../components/pseo-agent/AiModelPicker.jsx';
import ContentPreferencesForm, { useContentPreferences, CreditsPerPage } from '../components/pseo-agent/ContentPreferencesForm.jsx';

// "Automated pages": bulk page generation (up to MAX_KEYWORDS in one go,
// vs. 20 in "Create new pages"). Two ways to get keywords: upload a file, or
// let the AI research them. The user reviews and edits the list, then
// Generate saves it as a new plan and starts the existing one-page-at-a-time
// run (server/pseo/bulkRoutes.js). The normal flows are not changed.
// The AI model and Content Preferences are the same controls as "Create new
// pages" (AiModelPicker.jsx, ContentPreferencesForm.jsx), pre-filled from the
// project and saved to it on Generate; the server then snapshots them on the
// batch (server/pseo/generationOptions.js), so every page uses them.

const MAX_KEYWORDS = 200;
// "Spread over days" (daily drip, server/pseo/dripCampaigns.js): a bigger
// list, published a set number of pages a day.
const MAX_DRIP_KEYWORDS = 1000;
const MAX_PER_DAY = 50;
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const BROWSER_TZ = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
})();

function addDaysLabel(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
// Must match SUPPORTED_EXTENSIONS in server/pseo/bulkKeywords.js.
const SUPPORTED_EXTENSIONS = ['csv', 'xlsx', 'docx', 'txt'];
const ACCEPT = SUPPORTED_EXTENSIONS.map((e) => `.${e}`).join(',');
const SUPPORTED_LABEL = 'CSV, Excel (.xlsx), Word (.docx) or a text file (.txt)';

// SCRUM-155: the browser's "All files" option lets any file through the
// picker's accept filter, so every picked file is checked here too, before
// the "Read keywords" button can be used. The server checks again.
function checkKeywordFile(picked) {
  if (!picked) return '';
  const name = String(picked.name || '');
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    return `"${name}" can't be used. Only ${SUPPORTED_LABEL} files are supported.`;
  }
  if (!picked.size) return `"${name}" is empty. Add one keyword per line (or per row) and upload it again.`;
  return '';
}
const POLL_MS = 3000;

const REMOVED_REASON = {
  duplicate: 'exact duplicate of',
  'near-duplicate': 'too similar to',
  'already-in-project': 'already in this project as',
  'already-on-site': 'your website already has this page:',
  'same-url': 'would get the same page address as',
};

// Kept but marked for the user to decide (server: bulkKeywords.js dedupeKeywords(),
// siteInventory.js flagKeywordsOnSite()). Never removed automatically.
const FLAG_LABEL = {
  'near-duplicate': 'Similar to another keyword',
  'similar-in-project': 'Similar to an existing page',
  'already-on-site': 'Your site may have this',
};

function FlagBadge({ flag }) {
  if (!flag) return null;
  return (
    <span title={`${FLAG_LABEL[flag.reason] || 'Flagged'}: ${flag.similarTo}`}>
      <Badge tone="running">{FLAG_LABEL[flag.reason] || 'Flagged'}</Badge>
    </span>
  );
}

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
  const [count, setCount] = useState('100');
  const [jobStep, setJobStep] = useState('');
  const [error, setError] = useState('');

  const [rows, setRows] = useState([]);
  const [removed, setRemoved] = useState([]);
  const [warnings, setWarnings] = useState([]);
  const [showRemoved, setShowRemoved] = useState(false);
  const [newKeyword, setNewKeyword] = useState('');
  const [starting, setStarting] = useState(false);
  const [mode, setMode] = useState('now'); // now | drip
  const [perDay, setPerDay] = useState(10);
  const [publishHour, setPublishHour] = useState(9);
  const [startNow, setStartNow] = useState(true);
  // Content type (server/pseo/contentTypes.js): picked in a popup before
  // keywords are found or read; keyword research and every page follow it.
  const [contentTypes, setContentTypes] = useState([]);
  const [typesError, setTypesError] = useState('');
  const [contentType, setContentType] = useState(null);
  // The popup is open: null = closed; 'pick' = just choose; 'file' / 'research' = choose, then begin.
  const [picker, setPicker] = useState(null);
  const chosenType = contentTypes.find((t) => t.id === contentType) || null;

  const aiChoice = useAiModelChoice(project);
  const prefs = useContentPreferences(projectId);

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
    fetchContentTypes()
      .then((types) => !cancelled && setContentTypes(types))
      .catch((err) => !cancelled && setTypesError(err.message));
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
        // A list too big to make at once starts on "Spread over days".
        if ((job.result?.keywords || []).length > MAX_KEYWORDS) setMode('drip');
        setRemoved(job.result?.removed || []);
        setWarnings(job.result?.warnings || []);
        setStep('review');
      } catch (err) {
        setError(err.message);
        setStep('choose');
      }
    }, POLL_MS);
  }

  const countNum = Math.floor(Number(count));
  const countValid = Number.isInteger(countNum) && countNum >= 1 && countNum <= MAX_DRIP_KEYWORDS;

  // Asks for the content type first if none is chosen yet.
  function requestBegin(withFile) {
    if (!contentType) setPicker(withFile ? 'file' : 'research');
    else begin(withFile, contentType);
  }

  function chooseType(id) {
    const then = picker;
    setContentType(id);
    setPicker(null);
    if (then === 'file' || then === 'research') begin(then === 'file', id);
  }

  async function begin(withFile, type) {
    setError('');
    setStep('preparing');
    setJobStep(withFile ? 'Reading your file' : 'Researching your site and the web');
    try {
      const { jobId } = await prepareBulkKeywords({ projectId, file: withFile ? file : null, count: withFile ? undefined : countNum, contentType: type });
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
  const similarCount = rows.filter((r) => r.flag).length;
  const limit = mode === 'drip' ? MAX_DRIP_KEYWORDS : MAX_KEYWORDS;
  const overLimit = usable.length > limit;
  const perDayNum = Math.min(MAX_PER_DAY, Math.max(1, Math.floor(Number(perDay)) || 1));
  const perDayValid = Number.isInteger(Number(perDay)) && Number(perDay) >= 1 && Number(perDay) <= MAX_PER_DAY;
  const totalDays = Math.ceil(usable.length / perDayNum);

  function editRow(rowId, keyword) {
    // Edited by hand: used exactly as written; its old flag no longer applies.
    setRows((rs) => rs.map((r) => (r.rowId === rowId ? { ...r, keyword, edited: true, exact: true, flag: null, topic: null } : r)));
  }
  function setRowType(rowId, type) {
    setRows((rs) => rs.map((r) => (r.rowId === rowId ? { ...r, content_type: type } : r)));
  }
  function removeRow(rowId) {
    setRows((rs) => rs.filter((r) => r.rowId !== rowId));
  }
  function removeMarkedSimilar() {
    setRows((rs) => rs.filter((r) => !r.flag));
  }
  function removeFlagged() {
    setRows((rs) => rs.filter((r) => r.edited || r.relevance == null || r.relevance >= 5));
  }
  function addRow(e) {
    e.preventDefault();
    const keyword = newKeyword.trim();
    if (!keyword) return;
    setRows((rs) => [...rs, toRow({ keyword, edited: true, exact: true, ...(contentType ? { content_type: contentType } : {}) })]);
    setNewKeyword('');
  }

  async function generate() {
    setError('');
    setStarting(true);
    // exact: typed, uploaded or edited by the user (used exactly as written); false only for untouched AI-researched keywords.
    const keywords = usable.map((r) => ({ keyword: r.keyword.trim(), topic: r.topic || null, page_type: r.page_type || null, exact: r.exact !== false, ...(r.content_type ? { content_type: r.content_type } : {}) }));
    try {
      // Saved to the project first: the batch is snapshotted from it on start.
      if (!(await prefs.save())) {
        setError('Check the page options above.');
        setStarting(false);
        return;
      }
      await aiChoice.save();
      if (mode === 'drip') {
        await startDripCampaign({ projectId, keywords, pagesPerDay: perDayNum, publishHour, timezone: BROWSER_TZ, startNow });
      } else {
        await startBulkPages({ projectId, keywords });
      }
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
    <PseoAgentLayout project={project} activeTab="automated" showNewLink={false}>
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
                Create many pages for <span className="font-medium text-gray-700">{project.company_name}</span>: up to {MAX_KEYWORDS}{' '}
                at once, or up to {MAX_DRIP_KEYWORDS} spread over days. Upload your own keywords, or let the AI find them. Keywords
                your website already has a page for are removed, and you review the list before anything is generated.
              </p>
            )}

            {error && (
              <Alert tone="danger" className="mb-5">
                {error}
              </Alert>
            )}

            {picker && (
              <ContentTypePicker types={contentTypes} loadError={typesError} value={contentType} onChoose={chooseType} onClose={() => setPicker(null)} />
            )}

            <ContentTypeChip type={chosenType} onChange={step === 'choose' ? () => setPicker('pick') : null} />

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
                    onChange={(e) => {
                      const picked = e.target.files?.[0] || null;
                      const problem = checkKeywordFile(picked);
                      if (problem) {
                        setFile(null);
                        setError(problem);
                        e.target.value = '';
                        return;
                      }
                      setError('');
                      setFile(picked);
                      if (picked && !contentType) setPicker('pick');
                    }}
                    className="text-xs text-gray-600 mb-3 file:mr-2 file:rounded-md file:border-0 file:bg-gray-100 file:px-2.5 file:py-1.5 file:text-xs file:font-medium"
                  />
                  <Button className="mt-auto" onClick={() => requestBegin(true)} disabled={!file || project === null}>
                    Read keywords
                  </Button>
                </div>

                <div className="rounded-xl border border-gray-200 p-4 flex flex-col">
                  <div className="flex items-center gap-2 mb-1">
                    <Sparkles className="w-4 h-4 text-accent" />
                    <h2 className="text-sm font-semibold text-gray-900">No file? Let the AI find keywords</h2>
                  </div>
                  <p className="text-xs text-gray-500 mb-3">It reads your website and searches the web for keywords that fit what you offer. Takes a few minutes.</p>
                  <div className="max-w-[10rem] mb-1">
                    <Field label="How many" type="number" min={1} max={MAX_DRIP_KEYWORDS} step={1} value={count} onChange={(e) => setCount(e.target.value)} />
                  </div>
                  <p className={`text-xs mb-3 ${countValid ? 'text-gray-400' : 'text-danger'}`}>
                    {!countValid
                      ? `Enter a number from 1 to ${MAX_DRIP_KEYWORDS}.`
                      : countNum > MAX_KEYWORDS
                        ? `More than ${MAX_KEYWORDS} must be spread over days. Large lists take longer to research.`
                        : `1 to ${MAX_KEYWORDS} at once, or up to ${MAX_DRIP_KEYWORDS} spread over days.`}
                  </p>
                  <Button className="mt-auto" onClick={() => requestBegin(false)} disabled={project === null || !countValid}>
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
                  <div className="flex flex-wrap gap-2">
                    {similarCount > 0 && (
                      <Button variant="secondary" size="sm" onClick={removeMarkedSimilar}>
                        Remove {similarCount} marked similar
                      </Button>
                    )}
                    {flaggedCount > 0 && (
                      <Button variant="secondary" size="sm" onClick={removeFlagged}>
                        Remove {flaggedCount} that may not fit
                      </Button>
                    )}
                  </div>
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
                      {duplicateIds.has(r.rowId) ? (
                        <Badge tone="running">Duplicate</Badge>
                      ) : (
                        <>
                          <FlagBadge flag={r.flag} />
                          <RelevanceBadge row={r} />
                        </>
                      )}
                      {r.content_type && (
                        <select
                          value={r.content_type}
                          onChange={(e) => setRowType(r.rowId, e.target.value)}
                          aria-label={`Content type for ${r.keyword}`}
                          className="shrink-0 max-w-[11rem] text-xs rounded-md border-gray-200 py-1 pl-2 pr-7 text-gray-600 focus:border-accent focus:ring-accent"
                        >
                          {contentTypes.map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.id === 'mixed' ? 'AI chooses' : t.label}
                            </option>
                          ))}
                        </select>
                      )}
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

                <div className="mt-5 rounded-xl border border-gray-200 p-4">
                  <p className="text-sm font-semibold text-gray-900">Page options</p>
                  <p className="text-xs text-gray-500 mb-4">
                    The same options as Create new pages, saved to this project. This batch keeps them even if you change them later.
                  </p>
                  {prefs.loadError ? (
                    <Alert tone="danger">{prefs.loadError}</Alert>
                  ) : (
                    <div className="space-y-7">
                      <AiModelPicker choice={aiChoice} disabled={starting} description="Writes every page in this batch." />
                      <div className="border-t border-gray-100 pt-6">
                        {prefs.loading ? <Skeleton className="h-64 w-full" /> : <ContentPreferencesForm prefs={prefs} disabled={starting} />}
                      </div>
                    </div>
                  )}
                </div>

                <div className="mt-5 rounded-xl border border-gray-200 p-4">
                  <p className="text-sm font-semibold text-gray-900 mb-2">When to publish</p>
                  <SegmentedControl
                    value={mode}
                    onChange={setMode}
                    disabled={starting}
                    options={[
                      { value: 'now', label: 'Generate all now' },
                      { value: 'drip', label: 'Spread over days' },
                    ]}
                  />
                  {mode === 'drip' && (
                    <div className="mt-4 space-y-3">
                      <div className="flex flex-wrap items-end gap-3">
                        <div className="w-32">
                          <Field
                            label="Pages per day"
                            type="number"
                            min={1}
                            max={MAX_PER_DAY}
                            value={perDay}
                            onChange={(e) => setPerDay(e.target.value)}
                          />
                        </div>
                        <div className="w-36">
                          <Field as="select" label="Publish at" value={publishHour} onChange={(e) => setPublishHour(Number(e.target.value))}>
                            {HOURS.map((h) => (
                              <option key={h} value={h}>
                                {formatHour(h)}
                              </option>
                            ))}
                          </Field>
                        </div>
                        <p className="text-xs text-gray-500 pb-2">Your time zone: {BROWSER_TZ}</p>
                      </div>
                      <label className="flex items-center gap-2 text-sm text-gray-700">
                        <input type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} className="rounded border-gray-300" />
                        Make the first day’s pages right away
                      </label>
                      {perDayValid && usable.length > 0 ? (
                        <p className="text-sm text-gray-700">
                          {usable.length} keywords at {perDayNum} a day ={' '}
                          <span className="font-semibold">
                            {totalDays} day{totalDays === 1 ? '' : 's'}
                          </span>
                          , last batch around {addDaysLabel(Math.max(0, totalDays - (startNow ? 1 : 0)))}.
                        </p>
                      ) : (
                        !perDayValid && <p className="text-xs text-danger">Pages per day must be a whole number from 1 to {MAX_PER_DAY}.</p>
                      )}
                    </div>
                  )}
                </div>

                {overLimit && (
                  <Alert tone="danger" className="mt-4">
                    {mode === 'drip'
                      ? `At most ${MAX_DRIP_KEYWORDS} keywords per campaign. Remove ${usable.length - MAX_DRIP_KEYWORDS} to continue.`
                      : `At most ${MAX_KEYWORDS} keywords when generating all at once. Remove ${usable.length - MAX_KEYWORDS}, or choose “Spread over days” (up to ${MAX_DRIP_KEYWORDS}).`}
                  </Alert>
                )}

                <p className="text-xs text-gray-500 mt-5">
                  {mode === 'drip'
                    ? `Each day at ${formatHour(publishHour)} the next ${perDayNum} keyword${perDayNum === 1 ? ' is' : 's are'} made into pages, one at a time, with the same quality checks and publishing as your other pages, until the list runs out. You can pause, resume or cancel from the workflow page. If a page fails, it is marked failed and the next one starts.`
                    : 'Pages are made one at a time with the same quality checks and publishing as your other pages. 100 pages can take several hours; you can close this page and follow progress on the workflow page. If a page fails, it is marked failed and the next one starts.'}
                </p>

                {prefs.credits && usable.length > 0 && (
                  <div className="mt-4">
                    <CreditsPerPage credits={prefs.credits} pages={usable.length} />
                  </div>
                )}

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
                  <Button
                    className="sm:flex-1"
                    size="lg"
                    onClick={generate}
                    loading={starting}
                    disabled={starting || !usable.length || overLimit || (mode === 'drip' && !perDayValid) || prefs.loading || Boolean(prefs.loadError) || !aiChoice.ready}
                  >
                    {starting
                      ? 'Starting…'
                      : mode === 'drip'
                        ? `Publish ${perDayNum} a day for ${totalDays} day${totalDays === 1 ? '' : 's'}`
                        : `Generate ${usable.length} page${usable.length === 1 ? '' : 's'}`}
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
