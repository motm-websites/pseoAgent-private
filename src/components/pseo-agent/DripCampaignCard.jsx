import { useCallback, useEffect, useRef, useState } from 'react';
import { CalendarClock, Pause, Play, X, FastForward } from 'lucide-react';
import { fetchDripCampaigns, dripCampaignAction, updateDripCampaign } from '../../api.js';
import Card from '../ui/Card.jsx';
import Badge from '../ui/Badge.jsx';
import Button from '../ui/Button.jsx';
import ProgressBar from '../ui/ProgressBar.jsx';
import Alert from '../ui/Alert.jsx';
import { formatHour } from '../../lib/formatHour.js';

// Daily drip campaign (server/pseo/dripCampaigns.js) on the run page:
// "Day 3 of 50", pages published, the next batch, and Pause / Resume /
// Cancel / Run next batch now / change pages per day. Polls on its own,
// slowly: a batch runs once a day. `onBatchActivity` tells the run page to
// poll its page list again when a batch starts or ends.

const POLL_MS = 30000;
const STATUS_BADGE = {
  active: { tone: 'approved', label: 'Daily' },
  paused: { tone: 'neutral', label: 'Paused' },
  completed: { tone: 'live', label: 'Finished' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
};

function describeNextBatch(next) {
  if (!next) return null;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: next.timezone });
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toLocaleDateString('en-CA', { timeZone: next.timezone });
  const day =
    next.date === today
      ? 'today'
      : next.date === tomorrow
        ? 'tomorrow'
        : new Date(`${next.date}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  if (next.dueNow) return `Next ${next.pages} page${next.pages === 1 ? '' : 's'}: starting within 15 minutes`;
  return `Next ${next.pages} page${next.pages === 1 ? '' : 's'}: ${day} at ${formatHour(next.hour)} (${next.timezone})`;
}

export default function DripCampaignCard({ projectId, onBatchActivity }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [perDay, setPerDay] = useState(10);
  const lastRunning = useRef(null);
  const timer = useRef(null);

  const load = useCallback(async () => {
    try {
      const result = await fetchDripCampaigns(projectId);
      setData(result);
      const running = Boolean(result.campaigns?.[0]?.running);
      if (lastRunning.current !== null && lastRunning.current !== running && onBatchActivity) onBatchActivity();
      lastRunning.current = running;
    } catch {
      // The card is optional: a failed load just leaves it hidden.
    }
  }, [projectId, onBatchActivity]);

  useEffect(() => {
    let cancelled = false;
    async function tick() {
      await load();
      if (!cancelled) timer.current = setTimeout(tick, POLL_MS);
    }
    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer.current);
    };
  }, [load]);

  const campaign = data?.campaigns?.[0];
  if (!campaign) return null;

  async function act(action) {
    if (action === 'cancel' && !window.confirm('Cancel this daily campaign? Pages already published stay live. The keywords not yet published are kept but will not be made.')) return;
    setBusy(action);
    setError('');
    try {
      await dripCampaignAction(campaign.id, action);
      await load();
      if (onBatchActivity) onBatchActivity();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function savePerDay(e) {
    e.preventDefault();
    setBusy('edit');
    setError('');
    try {
      await updateDripCampaign(campaign.id, { pagesPerDay: Number(perDay) });
      setEditing(false);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  const { counts } = campaign;
  const badge = STATUS_BADGE[campaign.status] || STATUS_BADGE.active;
  const open = campaign.status === 'active' || campaign.status === 'paused';
  const dayLabel = campaign.day > 0 ? `Day ${campaign.day} of ${campaign.totalDays}` : `Starts soon · ${campaign.totalDays} days`;

  return (
    <Card>
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex items-center gap-2">
          <CalendarClock className="w-4 h-4 text-accent" />
          <h2 className="text-sm font-semibold text-gray-900">Daily publishing</h2>
          <Badge tone={campaign.running ? 'running' : badge.tone}>{campaign.running ? 'Making today’s pages' : badge.label}</Badge>
        </div>
        <span className="text-xs text-gray-500">{campaign.pagesPerDay} per day</span>
      </div>

      <ProgressBar
        value={counts.published}
        max={counts.total - counts.cancelled}
        label={`${open ? `${dayLabel} · ` : ''}${counts.published} of ${counts.total - counts.cancelled} published`}
        sublabel={[counts.failed ? `${counts.failed} failed` : '', counts.waiting ? `${counts.waiting} waiting` : ''].filter(Boolean).join(' · ')}
      />

      {campaign.status === 'active' && campaign.nextBatch && <p className="text-xs text-gray-500 mt-2">{describeNextBatch(campaign.nextBatch)}</p>}
      {campaign.status === 'paused' && campaign.pauseReason && <p className="text-xs text-gray-600 mt-2">{campaign.pauseReason}</p>}
      {campaign.status === 'cancelled' && counts.cancelled > 0 && (
        <p className="text-xs text-gray-500 mt-2">{counts.cancelled} keyword{counts.cancelled === 1 ? ' was' : 's were'} not made because the campaign was cancelled.</p>
      )}
      {counts.failed > 0 && <p className="text-xs text-gray-500 mt-1">Failed pages are skipped. Use Retry Page on each one below to try again.</p>}

      {open && !data.schedulerOn && (
        <Alert tone="warning" className="mt-3">
          Daily batches are switched off on this server, so new days will not start on their own. “Run next batch now” still works.
        </Alert>
      )}
      {error && <p className="text-xs text-danger mt-2">{error}</p>}

      {open && (
        <div className="flex flex-wrap items-center gap-2 mt-4 pt-3 border-t border-gray-100">
          {campaign.status === 'active' ? (
            <Button size="sm" variant="secondary" loading={busy === 'pause'} onClick={() => act('pause')}>
              <Pause className="w-3.5 h-3.5" /> Pause
            </Button>
          ) : (
            <Button size="sm" variant="secondary" loading={busy === 'resume'} onClick={() => act('resume')}>
              <Play className="w-3.5 h-3.5" /> Resume
            </Button>
          )}
          {campaign.status === 'active' && !campaign.running && counts.waiting > 0 && (
            <Button size="sm" variant="secondary" loading={busy === 'run-now'} onClick={() => act('run-now')}>
              <FastForward className="w-3.5 h-3.5" /> Run next batch now
            </Button>
          )}
          {editing ? (
            <form onSubmit={savePerDay} className="flex items-center gap-1.5">
              <input
                type="number"
                min={1}
                max={50}
                value={perDay}
                onChange={(e) => setPerDay(e.target.value)}
                className="w-16 text-sm rounded-md border-gray-300 px-2 py-1"
                aria-label="Pages per day"
              />
              <Button size="sm" type="submit" loading={busy === 'edit'}>
                Save
              </Button>
              <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </form>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setPerDay(campaign.pagesPerDay);
                setEditing(true);
              }}
            >
              Change pages per day
            </Button>
          )}
          <Button size="sm" variant="danger" className="ml-auto" loading={busy === 'cancel'} onClick={() => act('cancel')}>
            <X className="w-3.5 h-3.5" /> Cancel campaign
          </Button>
        </div>
      )}
    </Card>
  );
}
