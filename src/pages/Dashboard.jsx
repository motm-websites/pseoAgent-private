import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Search,
  Sparkles,
  GitBranch,
  Rocket,
  CheckCircle2,
  Plus,
  ArrowRight,
  Trash2,
  FilePlus2,
  Layers,
  FolderKanban,
  Globe,
  Loader2,
  ListChecks,
  MoreVertical,
} from 'lucide-react';
import { fetchProjects, fetchAutoRunStatus, deleteProject } from '../api.js';
import { summarizeRunStatus } from '../lib/pseoStatus.js';
import { formatRelativeTime } from '../lib/formatTimestamp.js';
import { useAuth } from '../hooks/useAuth.js';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import Card from '../components/ui/Card.jsx';
import Button from '../components/ui/Button.jsx';
import Badge from '../components/ui/Badge.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import StatCard from '../components/ui/StatCard.jsx';
import ActivityFeed from '../components/ui/ActivityFeed.jsx';
import ProgressBar from '../components/ui/ProgressBar.jsx';

const REFRESH_MS = 8000;
const ONE_DAY_MS = 86400000;

const IN_PROGRESS_STATUSES = new Set(['queued', 'publish_queued', 'generating', 'publishing', 'verifying']);

const ACTIVITY_META = {
  live: { tone: 'success', verb: 'went live' },
  committed: { tone: 'warning', verb: 'was published (live check pending)' },
  publishing: { tone: 'primary', verb: 'is publishing' },
  verifying: { tone: 'primary', verb: 'is being verified' },
  generating: { tone: 'primary', verb: 'is generating' },
  queued: { tone: 'neutral', verb: 'was queued' },
  publish_queued: { tone: 'neutral', verb: 'is waiting in the publish queue' },
  stopped: { tone: 'neutral', verb: 'was stopped' },
  failed: { tone: 'danger', verb: 'failed to generate' },
  verification_failed: { tone: 'danger', verb: 'failed live verification' },
};

// Builds the "Recent Activity" feed from data the dashboard already fetched
// for the status badges — no new API calls. Each entry contributes exactly
// ONE item reflecting its CURRENT real status + real timestamp (there is no
// historical event log in this app, so this is "what's true right now,
// sorted by when it became true," not a fabricated audit trail). Capped to
// the 8 most recent so this stays a glance view, not a second full list.
function buildActivityItems(projects, statuses) {
  const items = [];
  for (const project of projects) {
    const entries = statuses[project.id]?.entries || [];
    for (const entry of entries) {
      const meta = ACTIVITY_META[entry.generation_status];
      if (!meta) continue; // 'idle'/etc. — nothing happened yet, not an activity event
      const time = entry.published_at || entry.verified_at || entry.last_edited_at || entry.created_at;
      if (!time) continue;
      const title = entry.generated_content?.meta?.title || entry.keyword;
      items.push({
        id: entry.id,
        text: `"${title}" ${meta.verb}`,
        project: project.company_name,
        tone: meta.tone,
        sortTime: time,
        time: formatRelativeTime(time),
      });
    }
  }
  return items.sort((a, b) => new Date(b.sortTime) - new Date(a.sortTime)).slice(0, 8);
}

function initialsFor(name) {
  return (
    (name || '?')
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase())
      .join('') || '?'
  );
}

// Real, derived from the logged-in user's own account — never hardcoded.
function firstNameOf(user) {
  const fullName = user?.user_metadata?.full_name?.trim();
  if (fullName) return fullName.split(/\s+/)[0];
  return (user?.email || 'there').split('@')[0];
}

function greetingForHour(hour) {
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

const FULL_DATE_FORMAT = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' };

const STEPS = [
  { icon: Search, title: 'Analyze your website', description: 'We read your site and figure out what it does, who it serves, and where it already ranks.' },
  { icon: Sparkles, title: 'Build a PSEO strategy', description: 'A keyword-targeted content calendar — SEO, GEO (AI answer engines), and AEO angles for every page.' },
  { icon: GitBranch, title: 'Review, then generate', description: 'You finalize which keywords become pages before anything is written.' },
  { icon: Rocket, title: 'Publish, one at a time', description: 'Each page is generated, published, and confirmed live before the next one starts.' },
];

// Per-card overflow menu — consolidates the two bare icon buttons (create
// pages / delete) into one kebab menu, matching the reference's pattern.
// Same two real actions, no new functionality.
function ProjectCardMenu({ onCreatePages, onAutomatedPages, onDelete }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    function handleClickOutside(e) {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  return (
    <div className="relative shrink-0" ref={ref} onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="text-gray-300 hover:text-gray-600 hover:bg-gray-100 rounded-md p-1 transition-colors"
        aria-label="Project options"
      >
        <MoreVertical className="w-4 h-4" />
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 w-44 bg-white rounded-lg shadow-popover border border-gray-200 z-20 overflow-hidden py-1">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onCreatePages();
            }}
            className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            <FilePlus2 className="w-3.5 h-3.5" /> Create new pages
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onAutomatedPages();
            }}
            className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            <Layers className="w-3.5 h-3.5" /> Automated pages
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
            className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium text-danger hover:bg-danger-soft"
          >
            <Trash2 className="w-3.5 h-3.5" /> Delete website
          </button>
        </div>
      )}
    </div>
  );
}

// Front door for a returning user — the multi-project home.
//
// Reference pass 2 (seo-scale-agent.lovable.app — a Lovable mockup of this
// exact product, the authoritative visual target per "build the frontend
// like this"): adopts that mockup's personalized greeting, KPI row, and
// tag/progress project-card anatomy — every number here still traces back
// to real, already-fetched state (`projects`/`statuses`, the exact same
// data the previous version already rendered from). Three things visible in
// that reference are DELIBERATELY not reproduced because nothing backs them
// in this app: an "Avg SEO score" (no scoring system exists anywhere in this
// codebase), a "credits remaining" count (no metering/billing exists — see
// CreditsBadge.jsx), and its 4-tile "Quick Actions" grid (2 of its 4 actions
// — CSV keyword import, traffic/position analytics — aren't real features
// here; padding the grid with non-functional tiles just to match the
// reference's layout would be inventing functionality, so it's left out
// rather than faked).
export default function Dashboard() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [projects, setProjects] = useState(null); // null = loading
  const [statuses, setStatuses] = useState({});
  const [loadError, setLoadError] = useState('');
  const [confirmingId, setConfirmingId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [deleteErrors, setDeleteErrors] = useState({});

  useEffect(() => {
    let cancelled = false;
    fetchProjects()
      .then((all) => {
        if (cancelled) return;
        // This Supabase project is shared with the separate Landing Page
        // Builder app — source_url is only ever set by THIS app's own
        // project-creation routes, so filtering on it keeps that product's
        // projects out of this dashboard entirely.
        setProjects((all || []).filter((p) => p.source_url));
      })
      .catch((err) => !cancelled && setLoadError(err.message));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!projects || !projects.length) return;
    let cancelled = false;
    let timer = null;

    async function refresh() {
      const results = await Promise.all(
        projects.map((p) =>
          fetchAutoRunStatus(p.id)
            .then((s) => [p.id, s])
            .catch(() => [p.id, null])
        )
      );
      if (cancelled) return;
      const next = Object.fromEntries(results);
      setStatuses(next);
      const anyRunning = Object.values(next).some((s) => s?.running);
      if (anyRunning) timer = setTimeout(refresh, REFRESH_MS);
    }
    refresh();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [projects]);

  async function handleDelete(projectId) {
    setDeletingId(projectId);
    setDeleteErrors((prev) => {
      const next = { ...prev };
      delete next[projectId];
      return next;
    });
    try {
      await deleteProject(projectId);
      setProjects((prev) => (prev || []).filter((p) => p.id !== projectId));
      setConfirmingId(null);
    } catch (err) {
      setDeleteErrors((prev) => ({ ...prev, [projectId]: err.message }));
    } finally {
      setDeletingId(null);
    }
  }

  const now = Date.now();

  const liveCount = useMemo(
    () => (projects || []).reduce((sum, p) => sum + (statuses[p.id]?.entries || []).filter((e) => e.generation_status === 'live').length, 0),
    [projects, statuses]
  );
  const inProgressCount = useMemo(
    () => (projects || []).reduce((sum, p) => sum + (statuses[p.id]?.entries || []).filter((e) => IN_PROGRESS_STATUSES.has(e.generation_status)).length, 0),
    [projects, statuses]
  );
  // "Needs review" — entries sitting at 'idle' (planned, never finalized at
  // the mandatory keyword-review gate). Scope note: fetchAutoRunStatus only
  // returns each project's LATEST plan, so an older still-unreviewed plan
  // sitting behind a newer already-actioned one wouldn't be counted here —
  // an honest approximation from data already on hand, not a fabricated
  // number.
  const needsReviewCount = useMemo(
    () => (projects || []).reduce((sum, p) => sum + (statuses[p.id]?.entries || []).filter((e) => e.generation_status === 'idle').length, 0),
    [projects, statuses]
  );
  // Real trend deltas — a count of real rows whose real timestamp falls
  // inside the last 7 days. Never a fabricated percentage.
  const newProjectsThisWeek = useMemo(
    () => (projects || []).filter((p) => p.created_at && now - new Date(p.created_at).getTime() < 7 * ONE_DAY_MS).length,
    [projects, now]
  );
  const newLivePagesThisWeek = useMemo(
    () =>
      (projects || []).reduce(
        (sum, p) =>
          sum +
          (statuses[p.id]?.entries || []).filter(
            (e) => e.generation_status === 'live' && e.published_at && now - new Date(e.published_at).getTime() < 7 * ONE_DAY_MS
          ).length,
        0
      ),
    [projects, statuses, now]
  );
  const statsLoaded = Object.keys(statuses).length > 0;
  const activityItems = useMemo(() => buildActivityItems(projects || [], statuses), [projects, statuses]);

  if (projects === null) {
    return (
      <PseoAgentLayout showNewLink={false}>
        <main className="max-w-6xl mx-auto px-4 sm:px-6 py-10">
          {loadError ? (
            <p className="text-sm text-danger">{loadError}</p>
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
                <Skeleton className="h-24 rounded-2xl" />
                <Skeleton className="h-24 rounded-2xl" />
                <Skeleton className="h-24 rounded-2xl" />
                <Skeleton className="h-24 rounded-2xl" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Skeleton className="h-40 rounded-2xl" />
                <Skeleton className="h-40 rounded-2xl" />
              </div>
            </div>
          )}
        </main>
      </PseoAgentLayout>
    );
  }

  if (!projects.length) {
    return (
      <PseoAgentLayout showNewLink={false}>
        <main>
          <div className="bg-ink text-white relative overflow-hidden">
            <div className="absolute -top-32 -right-24 w-[28rem] h-[28rem] rounded-full bg-accent/10 blur-3xl" />
            <div className="relative max-w-3xl mx-auto px-4 sm:px-6 py-20 sm:py-28 text-center">
              <div className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-200 bg-white/5 border border-white/10 rounded-full px-3 py-1 mb-6">
                <Sparkles className="w-3 h-3" /> Programmatic SEO, on autopilot
              </div>
              <h1 className="text-4xl sm:text-6xl font-extrabold tracking-tight mb-5">QuickSEO</h1>
              <p className="text-lg text-gray-300 max-w-xl mx-auto mb-10 leading-relaxed">
                Analyze your website, build a programmatic SEO strategy, and publish keyword-targeted pages
                automatically — one at a time, each one verified live before the next begins.
              </p>
              <Button size="lg" onClick={() => navigate('/setup')}>
                <Search className="w-4 h-4" /> Help Me Generate PSEO Pages
              </Button>
            </div>
          </div>

          <div className="max-w-5xl mx-auto px-4 sm:px-6 py-14">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {STEPS.map((step, i) => (
                <Card key={step.title} className="relative">
                  <span className="absolute top-4 right-4 text-xs font-medium text-gray-300">{i + 1}</span>
                  <div className="w-9 h-9 rounded-lg bg-accent-soft flex items-center justify-center mb-3">
                    <step.icon className="w-4.5 h-4.5 text-accent" />
                  </div>
                  <h3 className="text-sm font-semibold text-gray-900 mb-1">{step.title}</h3>
                  <p className="text-xs text-gray-500 leading-relaxed">{step.description}</p>
                </Card>
              ))}
            </div>
            <Card className="mt-6 flex items-start gap-3">
              <CheckCircle2 className="w-4.5 h-4.5 text-success shrink-0 mt-0.5" />
              <p className="text-sm text-gray-600">
                <span className="font-medium text-gray-900">No page goes live without proof.</span> Every publish is
                independently checked at its real public URL before we ever call it live.
              </p>
            </Card>
          </div>
        </main>
      </PseoAgentLayout>
    );
  }

  return (
    <PseoAgentLayout showNewLink={false}>
      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-10">
        <div className="flex items-start justify-between gap-4 mb-7 flex-wrap">
          <div>
            <h1 className="font-serif text-2xl sm:text-3xl text-gray-900 tracking-tight">
              {greetingForHour(new Date().getHours())}, {firstNameOf(user)} 👋
            </h1>
            <p className="text-sm text-gray-500 mt-1">
              {new Intl.DateTimeFormat(undefined, FULL_DATE_FORMAT).format(new Date())}
              {statsLoaded && needsReviewCount > 0 && (
                <>
                  {' · '}
                  <span className="text-warning font-medium">
                    {needsReviewCount} page{needsReviewCount === 1 ? '' : 's'} need{needsReviewCount === 1 ? 's' : ''} your review
                  </span>
                </>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {/* Distinct from "Add website" below: secondary/outline style +
                a different icon+verb (Add New Page / create a page on an
                EXISTING website) so the two are never confused for the same
                action. Routes into PseoAgentSelectWebsite.jsx (choose which
                website), not directly into any generation flow. */}
            <Button variant="secondary" onClick={() => navigate('/add-page')}>
              <FilePlus2 className="w-4 h-4" /> Add Page
            </Button>
            <Button onClick={() => navigate('/setup')}>
              <Plus className="w-4 h-4" /> Add website
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
          <StatCard
            icon={FolderKanban}
            label="Total websites"
            value={projects.length}
            trend={newProjectsThisWeek > 0 ? `${newProjectsThisWeek} this week` : null}
            tone="primary"
          />
          <StatCard
            icon={Globe}
            label="Pages live"
            value={statsLoaded ? liveCount : null}
            trend={newLivePagesThisWeek > 0 ? `${newLivePagesThisWeek} this week` : null}
            tone="success"
          />
          <StatCard icon={Loader2} label="Pages in progress" value={statsLoaded ? inProgressCount : null} tone="warning" />
          <StatCard icon={ListChecks} label="Need your review" value={statsLoaded ? needsReviewCount : null} tone="primary" />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-4 content-start">
            {projects.map((project) => {
              const { label, tone } = summarizeRunStatus(statuses[project.id]);
              const entries = statuses[project.id]?.entries || [];
              const liveEntryCount = entries.filter((e) => e.generation_status === 'live').length;
              const idleEntryCount = entries.filter((e) => e.generation_status === 'idle').length;
              const awaitingReview = statsLoaded && entries.length > 0 && idleEntryCount === entries.length;
              const lastActivityTime =
                entries.reduce((latest, e) => {
                  const t = e.published_at || e.last_edited_at || e.created_at;
                  return t && (!latest || new Date(t) > new Date(latest)) ? t : latest;
                }, null) || project.created_at;
              return (
                <Card
                  key={project.id}
                  className="group cursor-pointer hover:border-accent/30 hover:shadow-popover transition-all"
                  onClick={() => navigate(awaitingReview ? `/projects/${project.id}/review` : `/projects/${project.id}`)}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <span className="flex w-9 h-9 shrink-0 items-center justify-center rounded-lg bg-accent text-xs font-semibold text-white">
                        {initialsFor(project.company_name)}
                      </span>
                      <div className="min-w-0 pt-0.5">
                        <h2 className="text-sm font-semibold text-gray-900 truncate">{project.company_name}</h2>
                        {project.source_url && (
                          <p className="text-xs font-mono text-gray-400 truncate">{project.source_url.replace(/^https?:\/\//, '')}</p>
                        )}
                      </div>
                    </div>
                    <ProjectCardMenu
                      onCreatePages={() => navigate(`/projects/${project.id}/add-pages`)}
                      onAutomatedPages={() => navigate(`/projects/${project.id}/automated-pages`)}
                      onDelete={() => setConfirmingId(project.id)}
                    />
                  </div>

                  {confirmingId === project.id && (
                    <div className="flex items-center gap-2 mt-2" onClick={(e) => e.stopPropagation()}>
                      <span className="text-xs text-gray-500">Delete this website?</span>
                      <button
                        type="button"
                        disabled={deletingId === project.id}
                        onClick={() => handleDelete(project.id)}
                        className="text-xs font-medium text-danger hover:text-red-700 disabled:opacity-50"
                      >
                        {deletingId === project.id ? 'Deleting…' : 'Yes, delete'}
                      </button>
                      <button
                        type="button"
                        disabled={deletingId === project.id}
                        onClick={() => setConfirmingId(null)}
                        className="text-xs font-medium text-gray-400 hover:text-gray-600 disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {deleteErrors[project.id] && (
                    <p className="text-xs text-danger mt-2" onClick={(e) => e.stopPropagation()}>
                      {deleteErrors[project.id]}
                    </p>
                  )}

                  <div className="mt-3">
                    <Badge tone={tone}>{label}</Badge>
                  </div>

                  {entries.length > 0 && !awaitingReview && (
                    <div className="mt-3">
                      <ProgressBar value={liveEntryCount} max={entries.length} sublabel={`${liveEntryCount} of ${entries.length} pages live`} />
                    </div>
                  )}

                  <div className="flex items-center justify-between mt-3 pt-3 border-t border-gray-100 gap-2">
                    <div className="min-w-0">
                      {lastActivityTime && <span className="text-xs text-gray-400 whitespace-nowrap">{formatRelativeTime(lastActivityTime)}</span>}
                      {project.live_url && (
                        <a
                          href={project.live_url}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="block text-[11px] font-mono text-gray-400 hover:text-accent truncate mt-0.5"
                        >
                          {project.live_url.replace(/^https?:\/\//, '')}
                        </a>
                      )}
                    </div>
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-accent shrink-0">
                      {awaitingReview ? 'Review keywords' : 'Open project'}{' '}
                      <ArrowRight className="w-3 h-3 group-hover:translate-x-0.5 transition-transform" />
                    </span>
                  </div>
                </Card>
              );
            })}
          </div>

          <div className="lg:col-span-1">
            <Card>
              <h2 className="text-sm font-semibold text-gray-900 mb-4">Recent activity</h2>
              <ActivityFeed items={activityItems} />
            </Card>
          </div>
        </div>
      </main>
    </PseoAgentLayout>
  );
}
