import { useEffect, useRef, useState, useCallback } from 'react';
import { useParams, useLocation } from 'react-router-dom';
import {
  Loader2,
  CheckCircle2,
  XCircle,
  Circle,
  Eye,
  GitBranch,
  Server,
  ExternalLink,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  Pencil,
  Sparkles,
  Square,
  PauseCircle,
  Trash2,
  RefreshCw,
  Clock,
} from 'lucide-react';
import {
  fetchAutoRunStatus,
  fetchPseoPreview,
  fetchPublishTargets,
  publishPseoEntry,
  regeneratePseoEntry,
  deletePseoEntryPermanent,
  resumeAutoRunPseo,
  stopPseoRun,
  fetchEntryContent,
  saveEntryContent,
  regenerateEntrySection,
  recheckPseoEntryLive,
} from '../api.js';
import { formatExactTimestamp } from '../lib/formatTimestamp.js';
import { projectBadge } from '../lib/pseoStatus.js';
import Field from '../components/ui/Field.jsx';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import Card from '../components/ui/Card.jsx';
import Badge from '../components/ui/Badge.jsx';
import Button from '../components/ui/Button.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import EmptyState from '../components/EmptyState.jsx';
import Modal from '../components/ui/Modal.jsx';
import ProgressBar from '../components/ui/ProgressBar.jsx';
import Alert, { InlineError } from '../components/ui/Alert.jsx';
import { siteDeployState, siteDeployText } from '../lib/siteDeployNote.js';
import DripCampaignCard from '../components/pseo-agent/DripCampaignCard.jsx';

const POLL_MS = 4000;

// generation_status -> { label, tone, Icon } — lpb_pseo_entries.
// generation_status enum: idle/queued/generating/generated/publishing/
// committed/live/failed.
//
// FIX (live-testing finding): 'committed' and 'live' previously shared the
// exact same CheckCircle2 icon, differing only by badge color (approved
// indigo vs. live green) — easy to misread as "basically the same, both
// done" at a glance. They are NOT the same: 'committed' means the publish
// call itself succeeded but independent live verification never confirmed
// the public URL within its timeout (publishEntry.js's
// decidePublishVerificationOutcome()) — the page may or may not actually be
// reachable. Now uses a distinct AlertTriangle icon and a label that says so
// directly, so the difference is visible without having to read the amber
// detail note underneath (EntryRow already shows entry.generation_error for
// a 'committed' row — that detail line is unchanged, this only fixes the
// badge itself misreading as an equivalent success).
// 'verifying', 'stopped', 'verification_failed' are newer additions to the
// generation_status enum (server/pseo/autoRunner.js/liveCheck.js) —
// 'verifying' is the up-to-8-minute live-confirmation window that used to be
// indistinguishable from the much faster 'publishing' commit step; 'stopped'
// is a deliberate user-requested pause (server/pseo/runCancellation.js),
// never a failure; 'verification_failed' is a DEFINITIVE, non-retryable
// verification failure (e.g. a reproduced 404/client-side-routing-not-found)
// as opposed to 'committed', which only ever means "timed out, inconclusive".
const STATUS_META = {
  idle: { label: 'Queued', tone: 'neutral', Icon: Circle },
  queued: { label: 'Queued', tone: 'neutral', Icon: Circle },
  // Waiting in the site's publish queue (server/pseo/publishQueue.js) after a
  // Publish / Re-publish click. Not an error: the server publishes it in turn.
  publish_queued: { label: 'In queue', tone: 'neutral', Icon: Clock },
  generating: { label: 'Generating…', tone: 'running', Icon: Loader2, spin: true },
  generated: { label: 'Generated', tone: 'approved', Icon: CheckCircle2 },
  publishing: { label: 'Publishing…', tone: 'running', Icon: Loader2, spin: true },
  verifying: { label: 'Verifying…', tone: 'running', Icon: Loader2, spin: true },
  committed: { label: 'Committed, not confirmed live', tone: 'approved', Icon: AlertTriangle },
  verification_failed: { label: 'Verification failed', tone: 'failed', Icon: XCircle },
  live: { label: 'Live', tone: 'live', Icon: CheckCircle2 },
  stopped: { label: 'Stopped', tone: 'neutral', Icon: PauseCircle },
  failed: { label: 'Failed', tone: 'failed', Icon: XCircle },
  // Daily drip (server/pseo/dripCampaigns.js): waiting for its day's batch,
  // or left over from a cancelled campaign.
  drip_waiting: { label: 'Scheduled', tone: 'neutral', Icon: Clock },
  drip_cancelled: { label: 'Not scheduled', tone: 'neutral', Icon: Circle },
};
// Daily drip pages that are not part of a run yet: left out of the
// "interrupted / Resume run" and "complete" checks, and they don't keep the
// fast polling going (the drip card polls on its own).
const DRIP_STATUSES = new Set(['drip_waiting', 'drip_cancelled']);

// A 'committed' page whose site is still building it, or whose site deploy
// failed (server/pseo/siteDeployRun.js): shown as such instead of the vague
// "not confirmed live".
const SITE_BUILDING_META = { label: 'Site building…', tone: 'running', Icon: Loader2, spin: true };
const SITE_UPDATE_FAILED_META = { label: 'Site update failed', tone: 'failed', Icon: XCircle };

const PREVIEWABLE_STATUSES = new Set([
  'generated',
  'publish_queued',
  'publishing',
  'verifying',
  'committed',
  'verification_failed',
  'live',
  'stopped',
  'failed',
]);
// Used for the polling loop's "has every page stopped moving" check —
// includes 'stopped'/'verification_failed' since neither will ever change on
// its own without the user acting. Deliberately NOT the same set used for
// doneCount/isComplete below (see DONE_STATUSES) — 'stopped' must still make
// the existing "Resume run" affordance appear, which only happens when
// isComplete is false.
const TERMINAL_STATUSES = new Set(['committed', 'verification_failed', 'live', 'stopped', 'failed', 'drip_waiting', 'drip_cancelled']);
// "This page won't move again without a resume/re-publish, AND it's not
// merely paused" — deliberately excludes 'stopped', so a project sitting at
// 'stopped' still reads as an incomplete run (stoppedEarly stays true below),
// which is what makes the existing "Resume run" button appear and correctly
// reuse resumeAutoRunPseo() for a user-initiated stop, not just a crash.
const DONE_STATUSES = new Set(['committed', 'verification_failed', 'live', 'failed']);
// A process is actively running for an entry in any of these states — drives
// the per-entry Stop button's visibility.
const ACTIVE_STATUSES = new Set(['generating', 'publishing', 'verifying']);
// An entry with SOME completed work to build on (content generated, or a
// previous publish attempt) that isn't currently mid-flight — offered a
// resume/continue/re-publish action.
// Published but not confirmed live: "Check live again" re-runs only the live check.
const RECHECK_STATUSES = new Set(['committed', 'verification_failed']);

// SCRUM-150: what to tell the user once Regenerate returns. null for a stop
// (the row already says "Stopped").
function regenerateNotice(result) {
  if (!result || result.stopped) return null;
  if (result.live) return { tone: 'success', text: 'Page regenerated and live. The new version has replaced the old one.' };
  if (result.published === false) return { tone: 'warning', text: `Page regenerated, but not published: ${result.message || 'no publishing connection'}` };
  return { tone: 'warning', text: 'Page regenerated and published, but not confirmed live yet. See the status above.' };
}
const RESUMABLE_STATUSES = new Set(['generated', 'committed', 'verification_failed', 'stopped', 'failed']);

// Distinguishes what a resume/continue/re-publish click should say it will
// do, per CLAUDE.md's "clearly distinguish Regenerate vs Edit vs Re-publish
// vs Resume/Continue" requirement — a user stopped mid-generation has
// nothing to publish yet (Continue), while one stopped mid-publish/verify
// already has content and possibly a commit to build on (Re-publish).
function resumeActionLabel(entry) {
  if (entry.generation_status === 'failed') return 'Retry Page';
  if (entry.generation_status === 'generated') return 'Continue';
  if (entry.generation_status === 'stopped') {
    return entry.stopped_at_stage === 'generating' ? 'Continue' : 'Re-publish';
  }
  return 'Re-publish';
}

// Describes a connected target in a method-agnostic way — the 4 publishing
// methods have completely different config shapes (github: owner/repo,
// wordpress: siteUrl, vercel: projectId, vps: sshHost), so there's no single
// field name that fits all of them the way `.config.owner/.config.repo`
// used to assume back when GitHub was the only possible source method.
function describeTarget(target) {
  if (!target) return null;
  const c = target.config || {};
  if (target.method === 'github') {
    if (!c.owner || !c.repo) return null;
    return `${c.owner}/${c.repo}${c.pseoOutputFolder ? ` → ${c.pseoOutputFolder}/` : ''}`;
  }
  if (target.method === 'wordpress') return c.siteUrl || null;
  if (target.method === 'vercel') return c.projectName || c.projectId || null;
  if (target.method === 'vps') return c.sshHost || c.host || null;
  if (target.method === 's3') return c.bucket ? `s3://${c.bucket}${c.prefix ? `/${c.prefix}` : ''}` : null;
  return null;
}

// A publish-target connection (github source, or a vercel/vps/wordpress
// deployment) maps to exactly one Workflow Progress stage state:
//   - no row at all yet -> 'pending' (never attempted)
//   - lpb_pseo_publish_targets.status === 'verified' -> 'done'
//   - lpb_pseo_publish_targets.status === 'failed' -> 'failed'
//   - anything else (a row exists but isn't resolved yet) -> 'active'
// SCRUM-156: a connection that failed its check (or was never checked) is
// shown as such, never as if it were set up and in use. Only verified
// connections are ever published through.
function TargetHealth({ target }) {
  if (!target || target.status === 'verified') return null;
  return (
    <span className={`font-medium ${target.status === 'failed' ? 'text-danger' : 'text-warning'}`}>
      · {target.status === 'failed' ? 'not working (connection failed), not used' : 'not verified yet, not used'}. Fix it in Manage Connections.
    </span>
  );
}

function targetStageState(target) {
  if (!target) return 'pending';
  if (target.status === 'verified') return 'done';
  if (target.status === 'failed') return 'failed';
  return 'active';
}

// A connected vertical timeline — same dot-on-a-line grammar as
// components/ui/ActivityFeed.jsx — instead of a bare icon list, so a
// multi-step pipeline reads as one connected sequence.
function StageRow({ label, state, isLast }) {
  // state: 'done' | 'active' | 'pending' | 'failed'
  const Icon = state === 'done' ? CheckCircle2 : state === 'failed' ? XCircle : state === 'active' ? Loader2 : Circle;
  const color = state === 'done' ? 'text-success' : state === 'failed' ? 'text-danger' : state === 'active' ? 'text-warning' : 'text-gray-300';
  const ring = state === 'done' ? 'ring-success-soft' : state === 'failed' ? 'ring-danger-soft' : state === 'active' ? 'ring-warning-soft' : 'ring-gray-100';
  return (
    <div className="relative flex items-start gap-3 pb-5 last:pb-0">
      {!isLast && <span className="absolute left-[11px] top-6 bottom-0 w-px bg-gray-200" />}
      <span className={`relative z-10 shrink-0 rounded-full ring-4 ${ring} bg-white`}>
        <Icon className={`w-[22px] h-[22px] ${color} ${state === 'active' ? 'animate-spin' : ''}`} />
      </span>
      <span className={`text-sm pt-0.5 ${state === 'pending' ? 'text-gray-400' : 'text-gray-800'}`}>{label}</span>
    </div>
  );
}

function PreviewModal({ entryId, keyword, onClose }) {
  const [html, setHtml] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetchPseoPreview(entryId)
      .then((data) => {
        if (!cancelled) setHtml(data.html);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [entryId]);

  return (
    <Modal title="Page preview" subtitle={keyword} onClose={onClose} size="xl">
      <div className="h-full bg-gray-50">
        {error && (
          <div className="p-4">
            <Alert tone="danger">{error}</Alert>
          </div>
        )}
        {!error && !html && (
          <div className="flex items-center justify-center h-full">
            <Loader2 className="w-5 h-5 text-gray-400 animate-spin" />
          </div>
        )}
        {html && <iframe title="Page preview" srcDoc={html} className="w-full h-full border-0" sandbox="" />}
      </div>
    </Modal>
  );
}

// A single regenerate-able piece: an instruction box + "Regenerate with AI"
// button (server/pseo/pseoRoutes.js's POST /regenerate-section) sitting under
// a raw-HTML textarea for the piece's own body. Deliberately raw HTML, not a
// rich editor — matches this codebase's own established page-editor
// convention (a textarea, not a WYSIWYG). onRegenerated receives the FULL
// merged content object the backend returns; the caller replaces its whole
// local `content` state with it rather than splicing just this piece back in.
function RegeneratableField({ label, value, onChange, entryId, sectionId, onRegenerated, rows = 4 }) {
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleRegenerate() {
    if (!instruction.trim()) return;
    setBusy(true);
    setError('');
    try {
      const result = await regenerateEntrySection({ entryId, sectionId, instruction: instruction.trim() });
      onRegenerated(result.content);
      setInstruction('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-1.5 bg-gray-50/70 border border-gray-100 rounded-xl p-3.5">
      <Field as="textarea" label={label} rows={rows} value={value || ''} onChange={onChange} className="font-mono text-xs" />
      <div className="flex items-center gap-2">
        <input
          type="text"
          placeholder="e.g. make this shorter, add a stat about..."
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          disabled={busy}
          className="flex-1 rounded-lg border-gray-300 text-xs placeholder:text-gray-400 shadow-sm focus:border-accent focus:ring-accent disabled:bg-gray-50"
        />
        <Button size="sm" variant="secondary" loading={busy} disabled={!instruction.trim()} onClick={handleRegenerate}>
          <Sparkles className="w-3 h-3" /> Regenerate
        </Button>
      </div>
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}

function EditModal({ entryId, keyword, onClose, onSavedContent }) {
  const [content, setContent] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchEntryContent(entryId)
      .then((data) => {
        if (!cancelled) setContent(data.content);
      })
      .catch((err) => !cancelled && setLoadError(err.message));
    return () => {
      cancelled = true;
    };
  }, [entryId]);

  function updateField(path, value) {
    setSaved(false);
    setContent((prev) => {
      const next = { ...prev };
      if (path === 'metaTitle') next.meta = { ...next.meta, title: value };
      else if (path === 'metaDescription') next.meta = { ...next.meta, description: value };
      else if (path === 'answerFirst') next.answerFirst = value;
      else if (path === 'ctaHeadline') next.cta = { ...next.cta, headline: value };
      else if (path === 'ctaBody') next.cta = { ...next.cta, bodyHtml: value };
      return next;
    });
  }

  // SCRUM-147: the page's SEO keywords (focus + other), editable after launch.
  const [newKeyword, setNewKeyword] = useState('');
  function setKeywords(primary, secondary) {
    setSaved(false);
    setContent((prev) => ({ ...prev, meta: { ...prev.meta, primaryKeyword: primary, secondaryKeywords: secondary } }));
  }
  function addKeyword() {
    const kw = newKeyword.trim().replace(/\s+/g, ' ');
    if (!kw) return;
    const others = content.meta?.secondaryKeywords || [];
    const all = [content.meta?.primaryKeyword || '', ...others].map((k) => String(k).toLowerCase());
    if (!all.includes(kw.toLowerCase())) setKeywords(content.meta?.primaryKeyword || '', [...others, kw]);
    setNewKeyword('');
  }

  function updateSection(index, value) {
    setSaved(false);
    setContent((prev) => {
      const sections = [...(prev.sections || [])];
      sections[index] = { ...sections[index], bodyHtml: value };
      return { ...prev, sections };
    });
  }

  function updateFaq(index, value) {
    setSaved(false);
    setContent((prev) => {
      const faq = [...(prev.faq || [])];
      faq[index] = { ...faq[index], answerHtml: value };
      return { ...prev, faq };
    });
  }

  function handleRegenerated(mergedContent) {
    setSaved(false);
    setContent(mergedContent);
  }

  async function handleSave() {
    setSaving(true);
    setSaveError('');
    try {
      await saveEntryContent(entryId, content);
      setSaved(true);
      onSavedContent(content);
    } catch (err) {
      setSaveError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title="Edit page content"
      subtitle={keyword}
      onClose={onClose}
      size="lg"
      footer={
        content && (
          <>
            <div className="text-xs">
              {saveError && <span className="text-danger">{saveError}</span>}
              {saved && !saveError && <span className="text-success">Saved.</span>}
            </div>
            <Button size="md" loading={saving} onClick={handleSave}>
              Save changes
            </Button>
          </>
        )
      }
    >
      <div className="p-4 space-y-4">
        {loadError && <Alert tone="danger">{loadError}</Alert>}
        {!loadError && !content && (
          <div className="flex items-center justify-center h-32">
            <Loader2 className="w-5 h-5 text-gray-400 animate-spin" />
          </div>
        )}

        {content && (
          <>
            <Field label="Meta title" value={content.meta?.title || ''} onChange={(e) => updateField('metaTitle', e.target.value)} />
            <div className="rounded-xl border border-gray-200 p-3.5 space-y-2.5">
              <p className="text-sm font-medium text-gray-700">SEO keywords</p>
              <Field
                label="Focus keyword"
                value={content.meta?.primaryKeyword || ''}
                onChange={(e) => setKeywords(e.target.value, content.meta?.secondaryKeywords || [])}
                helperText="The main search phrase this page targets. The page address stays the same."
              />
              <div>
                <span className="block text-sm font-medium text-gray-700 mb-1.5">Other keywords</span>
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {(content.meta?.secondaryKeywords || []).length === 0 && <span className="text-xs text-gray-400">None yet.</span>}
                  {(content.meta?.secondaryKeywords || []).map((kw, i) => (
                    <span key={`${kw}-${i}`} className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2.5 py-1 text-xs text-gray-700">
                      {kw}
                      <button
                        type="button"
                        aria-label={`Remove ${kw}`}
                        className="text-gray-400 hover:text-danger"
                        onClick={() => setKeywords(content.meta?.primaryKeyword || '', (content.meta?.secondaryKeywords || []).filter((_, j) => j !== i))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    value={newKeyword}
                    onChange={(e) => setNewKeyword(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addKeyword();
                      }
                    }}
                    placeholder="Add a keyword"
                    className="flex-1 rounded-lg border-gray-300 text-sm shadow-sm focus:border-accent focus:ring-accent"
                  />
                  <Button size="sm" variant="secondary" onClick={addKeyword} disabled={!newKeyword.trim()}>
                    Add
                  </Button>
                </div>
                <span className="block text-xs text-gray-400 mt-1.5 leading-relaxed">
                  Saved with the page and used when you rewrite a section. Re-publish to update the live page's SEO settings.
                </span>
              </div>
            </div>
            <Field
              as="textarea"
              rows={2}
              label="Meta description"
              value={content.meta?.description || ''}
              onChange={(e) => updateField('metaDescription', e.target.value)}
            />

            <RegeneratableField
              label="Opening paragraph (answer-first)"
              value={content.answerFirst}
              onChange={(e) => updateField('answerFirst', e.target.value)}
              entryId={entryId}
              sectionId="answerFirst"
              onRegenerated={handleRegenerated}
            />

            {(content.sections || []).map((s, i) => (
              <RegeneratableField
                key={i}
                label={`Section: ${s.heading}`}
                value={s.bodyHtml}
                onChange={(e) => updateSection(i, e.target.value)}
                entryId={entryId}
                sectionId={`section:${i}`}
                onRegenerated={handleRegenerated}
                rows={6}
              />
            ))}

            {(content.faq || []).map((f, i) => (
              <RegeneratableField
                key={i}
                label={`FAQ: ${f.question}`}
                value={f.answerHtml}
                onChange={(e) => updateFaq(i, e.target.value)}
                entryId={entryId}
                sectionId={`faq:${i}`}
                onRegenerated={handleRegenerated}
                rows={3}
              />
            ))}

            <Field label="CTA headline" value={content.cta?.headline || ''} onChange={(e) => updateField('ctaHeadline', e.target.value)} />
            <Field
              as="textarea"
              rows={2}
              label="CTA body"
              value={content.cta?.bodyHtml || ''}
              onChange={(e) => updateField('ctaBody', e.target.value)}
              className="font-mono text-xs"
            />
          </>
        )}
      </div>
    </Modal>
  );
}

// 1 -> "1st", 2 -> "2nd", 11 -> "11th".
function ordinal(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return `${n}${{ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th'}`;
}

function EntryRow({
  entry,
  index,
  onRetry,
  retrying,
  retryError,
  queuePosition,
  onStop,
  stopping,
  expanded,
  onToggleExpand,
  onRegenerate,
  regenerating,
  regenerateError,
  regenerateNotice,
  onDismissRegenerateNotice,
  onDelete,
  deleting,
  deleteError,
  onRecheck,
  rechecking,
  recheckNote,
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteConfirming, setDeleteConfirming] = useState(false);
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const deployState = entry.generation_status === 'committed' ? siteDeployState(entry) : null;
  const meta = deployState === 'building' ? SITE_BUILDING_META : deployState === 'failed' ? SITE_UPDATE_FAILED_META : STATUS_META[entry.generation_status] || STATUS_META.idle;
  const Icon = meta.Icon;
  const canPreview = PREVIEWABLE_STATUSES.has(entry.generation_status);
  const hasNotes = entry.seo_notes || entry.geo_notes || entry.aeo_notes;
  const isActive = ACTIVE_STATUSES.has(entry.generation_status);
  const isResumable = RESUMABLE_STATUSES.has(entry.generation_status);
  const liveSince = entry.generation_status === 'live' ? formatExactTimestamp(entry.published_at) : null;
  const lastEdited = formatExactTimestamp(entry.last_edited_at);

  return (
    <div className="py-4 border-b border-gray-100 last:border-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <p className="text-xs font-medium text-gray-400">Page {index + 1}</p>
            {entry.page_type && <span className="text-[10px] uppercase tracking-wide text-gray-300">{entry.page_type}</span>}
          </div>
          <p className="text-sm font-semibold text-gray-900 truncate">{entry.keyword}</p>
          {entry.topic && <p className="text-xs text-gray-500 truncate">{entry.topic}</p>}
        </div>
        <Badge tone={meta.tone} className="shrink-0">
          <Icon className={`w-3 h-3 mr-1 inline ${meta.spin ? 'animate-spin' : ''}`} />
          {entry.generation_status === 'publish_queued' && queuePosition ? `In queue · ${ordinal(queuePosition)}` : meta.label}
        </Badge>
      </div>

      {entry.generation_status === 'publish_queued' && (
        <p className="text-xs text-gray-500 mt-2">
          {queuePosition
            ? `Waiting for ${queuePosition === 1 ? 'the page' : `${queuePosition - 1} page${queuePosition - 1 === 1 ? '' : 's'}`} ahead of it on this site. It will publish automatically — no need to click again.`
            : 'Starting soon. It will publish automatically — no need to click again.'}
        </p>
      )}

      {/* A live page can still carry a non-blocking warning from its publish
          (e.g. WordPress showing no meta description, SCRUM-162). */}
      {entry.generation_status === 'live' && entry.generation_error && (
        <p className="text-xs text-amber-600 mt-2 break-words">{entry.generation_error}</p>
      )}
      {entry.generation_status === 'failed' && entry.generation_error && (
        <p className="text-xs text-danger mt-2 break-words">{entry.generation_error}</p>
      )}
      {entry.generation_status === 'committed' && (
        <div className="mt-2">
          {/* Live-testing finding: "Committed" alone read as success to a
              non-technical user. This plain-language line, always shown for
              a committed entry (not just when there's a technical error
              string), makes the distinction from "Live" explicit without
              changing the badge itself. The raw generation_error below it
              still carries the specific reason for anyone who wants it. */}
          {deployState === 'building' ? (
            <p className="text-xs text-gray-600 font-medium">Going live soon. The website is still building this page. Nothing to do.</p>
          ) : deployState === 'failed' ? (
            <p className="text-xs text-danger font-medium">Not live yet: the website's update failed.</p>
          ) : (
            <p className="text-xs text-warning font-medium">Published, but we could not confirm the page is publicly live yet.</p>
          )}
          {entry.generation_error && (
            <p className={`text-xs mt-0.5 break-words ${deployState === 'failed' ? 'text-red-600' : deployState === 'building' ? 'text-gray-500' : 'text-amber-600'}`}>
              {deployState ? siteDeployText(entry) : entry.generation_error}
            </p>
          )}
        </div>
      )}
      {entry.generation_status === 'verification_failed' && (
        <div className="mt-2">
          {/* Distinct from 'committed' above — this is a DEFINITIVE failure
              (e.g. a reproduced 404), not an inconclusive timeout, so it
              never suggests "wait and check again." */}
          <p className="text-xs text-danger font-medium">Published — verification failed.</p>
          {entry.generation_error && <p className="text-xs text-red-600 mt-0.5 break-words">{entry.generation_error}</p>}
        </div>
      )}
      {entry.generation_status === 'stopped' && (
        <p className="text-xs text-gray-500 mt-2">
          Stopped at:{' '}
          <span className="font-medium text-gray-700">
            {entry.stopped_at_stage === 'generating' ? 'Generating' : entry.stopped_at_stage === 'verifying' ? 'Verifying' : 'Publishing'}
          </span>
          {entry.generation_error && <span className="block mt-0.5 break-words">{entry.generation_error}</span>}
        </p>
      )}
      {recheckNote && <p className="text-xs text-gray-500 mt-1 break-words">{recheckNote}</p>}
      <InlineError>{retryError}</InlineError>
      <InlineError>{regenerateError}</InlineError>
      {regenerateNotice && (
        <Alert tone={regenerateNotice.tone} className="mt-2" onDismiss={onDismissRegenerateNotice}>
          {regenerateNotice.text}
        </Alert>
      )}
      <InlineError>{deleteError}</InlineError>

      {(liveSince || lastEdited) && (
        <p className="text-[11px] text-gray-400 mt-1.5">
          {liveSince && <span>Live since: {liveSince}</span>}
          {liveSince && lastEdited && <span className="mx-1.5">·</span>}
          {lastEdited && <span>Last edited: {lastEdited}</span>}
        </p>
      )}

      <div className="flex items-center gap-4 mt-2.5 flex-wrap">
        {canPreview && (
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:text-accent-hover transition-colors"
          >
            <Eye className="w-3.5 h-3.5" /> Preview
          </button>
        )}
        {canPreview && (
          <button
            type="button"
            onClick={() => setEditOpen(true)}
            className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:text-accent-hover transition-colors"
          >
            <Pencil className="w-3.5 h-3.5" /> Edit
          </button>
        )}
        {entry.live_url && (
          <a
            href={entry.live_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-gray-700 transition-colors"
          >
            <ExternalLink className="w-3.5 h-3.5" /> View live page
          </a>
        )}
        {RECHECK_STATUSES.has(entry.generation_status) && (
          <button
            type="button"
            disabled={rechecking}
            onClick={onRecheck}
            className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:text-accent-hover disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${rechecking ? 'animate-spin' : ''}`} /> {rechecking ? 'Checking…' : 'Check live again'}
          </button>
        )}
        {isActive && (
          <button
            type="button"
            disabled={stopping}
            onClick={onStop}
            className="inline-flex items-center gap-1 text-xs font-medium text-danger hover:text-red-700 disabled:opacity-50 transition-colors"
          >
            <Square className="w-3 h-3" /> {stopping ? 'Stopping…' : 'Stop'}
          </button>
        )}
        {isResumable && (
          <button
            type="button"
            disabled={retrying}
            onClick={onRetry}
            className="inline-flex items-center gap-1 text-xs font-medium text-warning hover:text-amber-800 disabled:opacity-50 transition-colors"
          >
            <RotateCcw className={`w-3.5 h-3.5 ${retrying ? 'animate-spin' : ''}`} /> {retrying ? 'Working…' : resumeActionLabel(entry)}
          </button>
        )}
        {canPreview && !isActive && !regenerateOpen && (
          <button
            type="button"
            disabled={regenerating}
            onClick={() => setRegenerateOpen(true)}
            className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:text-accent-hover disabled:opacity-50 transition-colors"
          >
            <Sparkles className="w-3.5 h-3.5" /> Regenerate
          </button>
        )}
        {!isActive && !deleteConfirming && (
          <button
            type="button"
            onClick={() => setDeleteConfirming(true)}
            className="inline-flex items-center gap-1 text-xs font-medium text-gray-400 hover:text-danger transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" /> Delete
          </button>
        )}
        {deleteConfirming && (
          <span className="flex items-center gap-2 text-xs">
            <span className="text-gray-500">Delete permanently?</span>
            <button type="button" onClick={onDelete} disabled={deleting} className="text-danger font-medium hover:underline">
              {deleting ? 'Deleting…' : 'Yes'}
            </button>
            <button type="button" onClick={() => setDeleteConfirming(false)} className="text-gray-500 hover:underline">
              Cancel
            </button>
          </span>
        )}
        {hasNotes && (
          <button
            type="button"
            onClick={onToggleExpand}
            className="inline-flex items-center gap-1 text-xs font-medium text-gray-400 hover:text-gray-600 ml-auto transition-colors"
          >
            {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />} Strategy notes
          </button>
        )}
      </div>

      {expanded && hasNotes && (
        <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs bg-gray-50 rounded-xl p-3.5">
          {entry.seo_notes && (
            <div>
              <p className="font-semibold text-gray-600 mb-0.5">SEO</p>
              <p className="text-gray-500 leading-relaxed">{entry.seo_notes}</p>
            </div>
          )}
          {entry.geo_notes && (
            <div>
              <p className="font-semibold text-gray-600 mb-0.5">GEO (AI answers)</p>
              <p className="text-gray-500 leading-relaxed">{entry.geo_notes}</p>
            </div>
          )}
          {entry.aeo_notes && (
            <div>
              <p className="font-semibold text-gray-600 mb-0.5">AEO (featured snippets)</p>
              <p className="text-gray-500 leading-relaxed">{entry.aeo_notes}</p>
            </div>
          )}
        </div>
      )}

      {regenerateOpen && (
        <div className="mt-3 p-3.5 rounded-xl border border-gray-200 bg-gray-50/60 space-y-2.5">
          <Field
            as="textarea"
            rows={2}
            label="What should be different this time?"
            helperText="Optional — leave blank and PSEO Agent will identify weaknesses from the previous page automatically."
            placeholder="e.g. Make the CTA more direct, add more pricing detail…"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            disabled={regenerating}
          />
          <div className="flex items-center gap-3">
            <Button
              size="sm"
              loading={regenerating}
              onClick={() => {
                onRegenerate(feedback);
                setFeedback('');
              }}
            >
              Regenerate page
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={regenerating}
              onClick={() => {
                setRegenerateOpen(false);
                setFeedback('');
              }}
            >
              Cancel
            </Button>
            {regenerating && (
              <span className="text-xs text-gray-500">
                Regenerating… this can take a few minutes. The current live page stays up until it succeeds.
              </span>
            )}
          </div>
        </div>
      )}

      {previewOpen && <PreviewModal entryId={entry.id} keyword={entry.keyword} onClose={() => setPreviewOpen(false)} />}
      {editOpen && (
        <EditModal entryId={entry.id} keyword={entry.keyword} onClose={() => setEditOpen(false)} onSavedContent={() => {}} />
      )}
    </div>
  );
}

export default function PseoAgentRun() {
  const { id: projectId } = useParams();
  const location = useLocation();
  const [data, setData] = useState(null);
  const [publishTargets, setPublishTargets] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [warnings] = useState(location.state?.warnings || []);
  const [warningsDismissed, setWarningsDismissed] = useState(false);
  const [expandedIds, setExpandedIds] = useState(new Set());
  // One entry per page being sent to the publish queue (several can be clicked at once).
  const [retryingIds, setRetryingIds] = useState(() => new Set());
  const [retryErrors, setRetryErrors] = useState({});
  const [recheckingId, setRecheckingId] = useState(null);
  const [recheckNotes, setRecheckNotes] = useState({});
  const [regeneratingId, setRegeneratingId] = useState(null);
  const [regenerateErrors, setRegenerateErrors] = useState({});
  // SCRUM-150: a confirmation once Regenerate finishes, per page.
  const [regenerateNotices, setRegenerateNotices] = useState({});
  const [deletingId, setDeletingId] = useState(null);
  const [deleteErrors, setDeleteErrors] = useState({});
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState('');
  const [stoppingId, setStoppingId] = useState(null); // a specific entry's own Stop button
  const [stoppingRun, setStoppingRun] = useState(false); // the page-level Stop button
  const [stopError, setStopError] = useState('');
  const timerRef = useRef(null);
  const pollNowRef = useRef(null); // restarts polling after a page is queued
  // Stable, so DripCampaignCard's polling effect isn't restarted every render.
  const pollNow = useCallback(() => {
    if (pollNowRef.current) pollNowRef.current();
  }, []);

  const load = useCallback(async () => {
    try {
      const result = await fetchAutoRunStatus(projectId);
      setData(result);
      setLoadError('');
      return result;
    } catch (err) {
      setLoadError(err.message);
      return null;
    }
  }, [projectId]);

  const loadPublishTargets = useCallback(async () => {
    try {
      const targets = await fetchPublishTargets(projectId);
      setPublishTargets(targets);
      return targets;
    } catch {
      setPublishTargets((prev) => prev ?? []);
      return null;
    }
  }, [projectId]);

  // Polls while the run is active (or hasn't reported in yet at all), stops
  // once the server confirms it's no longer running AND every page has
  // reached a terminal state. Handles a page refresh/reload gracefully:
  // state is entirely server-side (lpb_pseo_entries.generation_status), so
  // re-mounting this component just resumes polling from whatever the DB
  // currently shows.
  useEffect(() => {
    let cancelled = false;

    async function tick() {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      const [result] = await Promise.all([load(), loadPublishTargets()]);
      if (cancelled) return;
      const entries = result?.entries || [];
      const allTerminal = entries.length > 0 && entries.every((e) => TERMINAL_STATUSES.has(e.generation_status));
      const stillGoing = !result || result.running || !allTerminal;
      if (stillGoing) {
        timerRef.current = setTimeout(tick, POLL_MS);
      }
    }
    pollNowRef.current = tick;
    tick();

    return () => {
      cancelled = true;
      pollNowRef.current = null;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [load, loadPublishTargets]);

  // Live check only (no regenerate, no re-publish, no credits). When the page
  // is live the server marks it 'live' and the reload turns the row green.
  async function handleRecheck(entry) {
    setRecheckingId(entry.id);
    let note;
    try {
      const result = await recheckPseoEntryLive(entry.id);
      note = result.live ? '' : `Not live yet: ${result.detail || 'the page did not load'}`;
    } catch (err) {
      note = err.message;
    } finally {
      setRecheckNotes((prev) => ({ ...prev, [entry.id]: note }));
      setRecheckingId(null);
      load();
    }
  }

  // Publish / Re-publish: the server only adds the page to its site's publish
  // queue and answers right away; the row then shows "In queue" and updates
  // through polling. Each page has its own "Working…" state, so clicking many
  // pages shows each one correctly.
  async function handleRetry(entry) {
    setRetryingIds((prev) => new Set(prev).add(entry.id));
    setRetryErrors((prev) => {
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    try {
      await publishPseoEntry(projectId, entry.id);
    } catch (err) {
      setRetryErrors((prev) => ({ ...prev, [entry.id]: err.message }));
    } finally {
      setRetryingIds((prev) => {
        const next = new Set(prev);
        next.delete(entry.id);
        return next;
      });
      if (pollNowRef.current) pollNowRef.current();
      else load();
    }
  }

  // Regenerate feature — same entry id/keyword throughout, never a second
  // entry. The server always analyzes the previous page automatically and
  // combines that with `feedback` when it's a non-blank string (never a
  // replacement for the automatic analysis). A thrown error means the
  // previous, already-live page was left completely untouched — this page's
  // own polling (load()) keeps reflecting whatever's actually true
  // server-side either way.
  async function handleRegenerate(entry, feedback) {
    setRegeneratingId(entry.id);
    setRegenerateErrors((prev) => {
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    setRegenerateNotices((prev) => {
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    try {
      const result = await regeneratePseoEntry(projectId, entry.id, feedback);
      const notice = regenerateNotice(result);
      if (notice) setRegenerateNotices((prev) => ({ ...prev, [entry.id]: notice }));
    } catch (err) {
      setRegenerateErrors((prev) => ({ ...prev, [entry.id]: err.message }));
    } finally {
      setRegeneratingId(null);
      load();
    }
  }

  // Delete feature — permanently removes the entry from every system PSEO
  // Agent controls. No local list-splicing needed: GET
  // /auto-run-status/:projectId already excludes a soft-deleted entry
  // (generation_status='deleted') server-side, so the next load() simply
  // stops including it.
  async function handleDelete(entry) {
    setDeletingId(entry.id);
    setDeleteErrors((prev) => {
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    try {
      await deletePseoEntryPermanent(entry.id);
      await load();
    } catch (err) {
      setDeleteErrors((prev) => ({ ...prev, [entry.id]: err.message }));
    } finally {
      setDeletingId(null);
    }
  }

  // Continues an interrupted run — either a server restart mid-run, OR a
  // project sitting at 'stopped' because the user clicked Stop (both leave
  // isComplete false / stoppedEarly true, see DONE_STATUSES above) — without
  // regenerating anything already done.
  async function handleResume() {
    setResuming(true);
    setResumeError('');
    try {
      await resumeAutoRunPseo(projectId);
      load();
    } catch (err) {
      setResumeError(err.message);
    } finally {
      setResuming(false);
    }
  }

  // A single stop-run request handles both "stop this one entry" (a lone
  // ad-hoc publish, or the page currently mid-flight in a batch run) and
  // "stop the whole run" — the backend flag is project-scoped either way;
  // `entryId` is only used locally, to know which button shows its own
  // spinner while the request is in flight.
  async function handleStop(entryId) {
    if (entryId) setStoppingId(entryId);
    else setStoppingRun(true);
    setStopError('');
    try {
      await stopPseoRun(projectId);
    } catch (err) {
      setStopError(err.message);
    } finally {
      if (entryId) setStoppingId(null);
      else setStoppingRun(false);
      load();
    }
  }

  function toggleExpanded(entryId) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }

  if (loadError && !data) {
    return (
      <PseoAgentLayout>
        <main className="px-4 py-10">
          <div className="max-w-3xl mx-auto">
            <Card padding="lg">
              <Alert tone="danger">{loadError}</Alert>
            </Card>
          </div>
        </main>
      </PseoAgentLayout>
    );
  }

  if (!data) {
    return (
      <PseoAgentLayout>
        <main className="px-4 py-10">
          <div className="max-w-3xl mx-auto space-y-4">
            <Skeleton className="h-8 w-40" />
            <Skeleton className="h-40 w-full" />
          </div>
        </main>
      </PseoAgentLayout>
    );
  }

  const { project, publishTarget: sourceTarget, entries, running } = data;
  // A second, SEPARATE deployment connection (the older "GitHub source +
  // additional deployment" combined-setup path) — excluded by id, not just
  // by "not github", since sourceTarget itself is now often wordpress/
  // vercel/vps on its own (GitHub is no longer mandatory), and without the
  // id check this would otherwise re-find and duplicate that exact same
  // single target as if it were a second connection.
  const deploymentTarget = (publishTargets || []).find((t) => t.id !== sourceTarget?.id && t.method !== 'github') || null;

  const liveCount = entries.filter((e) => e.generation_status === 'live').length;
  const committedCount = entries.filter((e) => e.generation_status === 'committed').length;
  const failedCount = entries.filter((e) => e.generation_status === 'failed').length;

  const doneCount = entries.filter((e) => DONE_STATUSES.has(e.generation_status)).length;
  const scheduledCount = entries.filter((e) => e.generation_status === 'drip_waiting').length;
  const notScheduledCount = entries.filter((e) => e.generation_status === 'drip_cancelled').length;
  const runEntryCount = entries.filter((e) => !DRIP_STATUSES.has(e.generation_status)).length;
  const isComplete = !running && runEntryCount > 0 && doneCount === runEntryCount && scheduledCount === 0;
  // Every page is processed strictly one at a time and a single page's
  // failure never stops the run — so a normal completed run always ends
  // with every entry in a terminal state. If the run isn't currently active
  // AND some entries are still not done, either the whole process was
  // interrupted (e.g. a server restart) partway through, or the user
  // clicked Stop — either way, Resume run can continue from there without
  // regenerating anything already done.
  const stoppedEarly = !running && runEntryCount > 0 && doneCount < runEntryCount;
  const stoppedByUserCount = entries.filter((e) => e.generation_status === 'stopped').length;
  // Same reading of the pages as the dashboard card (SCRUM-161).
  const badge = projectBadge({ entries: entries.filter((e) => !DRIP_STATUSES.has(e.generation_status)), running, scheduledCount });
  const websiteAnalyzed = entries.length > 0 || Boolean(data.plan);

  const sourceStageState = targetStageState(sourceTarget);
  const deploymentStageState = targetStageState(deploymentTarget);

  const stages = [
    { label: 'Website analyzed', state: websiteAnalyzed ? 'done' : running ? 'active' : 'pending' },
    {
      label:
        sourceStageState === 'failed'
          ? `Publishing connection failed (${sourceTarget.method})`
          : sourceStageState === 'active'
            ? `Connecting publishing (${sourceTarget.method})…`
            : sourceTarget
              ? `Publishing connected (${sourceTarget.method})`
              : 'Publishing connected',
      state: sourceStageState,
    },
    ...(deploymentTarget
      ? [
          {
            label:
              deploymentStageState === 'failed'
                ? `Additional deployment connection failed (${deploymentTarget.method})`
                : deploymentStageState === 'active'
                  ? 'Connecting additional deployment…'
                  : `Additional deployment connected (${deploymentTarget.method})`,
            state: deploymentStageState,
          },
        ]
      : []),
    { label: 'PSEO strategy + content plan', state: entries.length > 0 ? 'done' : running ? 'active' : 'pending' },
  ];

  // PseoAgentLayout's `project` prop expects { id, company_name, source_url }
  // (the shape fetchProjects()/Dashboard/ProjectSwitcher all already use) —
  // this route's own GET /auto-run-status response instead uses
  // { id, companyName, sourceUrl } (pseoRoutes.js's own field naming for
  // that endpoint), so it's mapped here rather than either endpoint being
  // changed to match the other.
  const layoutProject = { id: project.id, company_name: project.companyName, source_url: project.sourceUrl };

  return (
    <PseoAgentLayout project={layoutProject} activeTab="activity">
      <main className="px-4 py-10">
        <div className="max-w-3xl mx-auto space-y-5">
          {warnings.length > 0 && !warningsDismissed && (
            <Alert tone="warning" onDismiss={() => setWarningsDismissed(true)}>
              {warnings.map((w, i) => (
                <p key={i}>{w}</p>
              ))}
            </Alert>
          )}

          <Card padding="lg">
            <div className="flex items-start justify-between gap-3 mb-1">
              <div className="flex items-start gap-3 min-w-0">
                <span className="flex w-10 h-10 shrink-0 items-center justify-center rounded-xl bg-ink text-sm font-semibold text-white">
                  {(project.companyName || '?').trim().charAt(0).toUpperCase()}
                </span>
                <h1 className="text-xl font-bold text-gray-900 tracking-tight pt-1.5 truncate">{project.companyName}</h1>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Badge tone={badge.tone}>{badge.label}</Badge>
                {running && (
                  <Button variant="danger" size="sm" loading={stoppingRun} onClick={() => handleStop(null)}>
                    <Square className="w-3.5 h-3.5" /> Stop
                  </Button>
                )}
              </div>
            </div>
            {stopError && <p className="text-xs text-danger mb-2">{stopError}</p>}
            {project.sourceUrl && <p className="text-sm font-mono text-gray-500 mb-3 pl-[3.25rem]">{project.sourceUrl}</p>}

            <div className="flex flex-col gap-1 text-xs text-gray-500">
              {sourceTarget && (
                <div className="flex items-center gap-1.5">
                  <GitBranch className="w-3.5 h-3.5" />
                  Publishing via: <span className="font-medium text-gray-700 capitalize">{sourceTarget.method}</span>
                  {describeTarget(sourceTarget) && <span className="text-gray-400 font-mono">— {describeTarget(sourceTarget)}</span>}
                  <TargetHealth target={sourceTarget} />
                </div>
              )}
              {deploymentTarget && (
                <div className="flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5" />
                  Deployment: <span className="font-medium text-gray-700 capitalize">{deploymentTarget.method}</span>
                  {describeTarget(deploymentTarget) && <span className="text-gray-400 font-mono">— {describeTarget(deploymentTarget)}</span>}
                  <TargetHealth target={deploymentTarget} />
                </div>
              )}
            </div>

            {entries.length > 0 && (
              <div className="mt-4">
                <ProgressBar
                  value={doneCount}
                  max={entries.length - notScheduledCount}
                  label={`${doneCount} of ${entries.length - notScheduledCount} pages done${scheduledCount ? ` · ${scheduledCount} scheduled` : ''}`}
                  sublabel={`${liveCount} live · ${committedCount} committed${failedCount ? ` · ${failedCount} failed` : ''}`}
                />
              </div>
            )}

            {stoppedEarly && (
              <div className="mt-4 pt-4 border-t border-gray-100">
                <p className="text-xs text-gray-500 mb-2 leading-relaxed">
                  {stoppedByUserCount > 0
                    ? `Stopped before every page was processed (${stoppedByUserCount} page${stoppedByUserCount === 1 ? '' : 's'} paused). Already-live pages won't be regenerated.`
                    : "This run was interrupted before every page was processed (e.g. a server restart). Already-live pages won't be regenerated."}
                </p>
                <Button size="sm" variant="secondary" loading={resuming} onClick={handleResume}>
                  Resume run
                </Button>
                {resumeError && <p className="text-xs text-danger mt-2">{resumeError}</p>}
              </div>
            )}
          </Card>

          <DripCampaignCard projectId={projectId} onBatchActivity={pollNow} />

          <Card>
            <h2 className="text-sm font-semibold text-gray-900 mb-3">Workflow progress</h2>
            {stages.map((s, i) => (
              <StageRow key={s.label} label={s.label} state={s.state} isLast={i === stages.length - 1} />
            ))}
          </Card>

          <Card>
            {entries.length === 0 ? (
              <EmptyState
                icon={Loader2}
                title="Analyzing your website…"
                description="We're reading your site and planning your first batch of pages. This page will update automatically."
              />
            ) : (
              <div>
                {entries.map((entry, i) => (
                  <EntryRow
                    key={entry.id}
                    entry={entry}
                    index={i}
                    onRetry={() => handleRetry(entry)}
                    retrying={retryingIds.has(entry.id)}
                    retryError={retryErrors[entry.id]}
                    queuePosition={data?.publishQueue?.[entry.id]}
                    onStop={() => handleStop(entry.id)}
                    stopping={stoppingId === entry.id}
                    expanded={expandedIds.has(entry.id)}
                    onToggleExpand={() => toggleExpanded(entry.id)}
                    onRegenerate={(feedback) => handleRegenerate(entry, feedback)}
                    regenerating={regeneratingId === entry.id}
                    regenerateError={regenerateErrors[entry.id]}
                    regenerateNotice={regenerateNotices[entry.id]}
                    onDismissRegenerateNotice={() =>
                      setRegenerateNotices((prev) => {
                        const next = { ...prev };
                        delete next[entry.id];
                        return next;
                      })
                    }
                    onDelete={() => handleDelete(entry)}
                    deleting={deletingId === entry.id}
                    deleteError={deleteErrors[entry.id]}
                    onRecheck={() => handleRecheck(entry)}
                    rechecking={recheckingId === entry.id}
                    recheckNote={RECHECK_STATUSES.has(entry.generation_status) ? recheckNotes[entry.id] : ''}
                  />
                ))}
              </div>
            )}
          </Card>

          {isComplete && (
            <Card className="text-center">
              <p className="text-sm font-medium text-gray-900 mb-1">
                {badge.label === 'Complete' ? 'Publishing complete' : 'Publishing finished: some pages are not live yet'}
              </p>
              <p className="text-sm text-gray-500">
                {entries.length} requested · {liveCount} live · {committedCount} committed
                {failedCount ? ` · ${failedCount} failed` : ''}
              </p>
            </Card>
          )}
        </div>
      </main>
    </PseoAgentLayout>
  );
}
