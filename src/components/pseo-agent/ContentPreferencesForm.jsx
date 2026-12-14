import { useEffect, useState } from 'react';
import { Image as ImageIcon, ListTree, MousePointerClick, FileText, ChartColumn, ChartLine } from 'lucide-react';
import { fetchContentPreferences, saveContentPreferences, estimateCredits } from '../../api.js';
import Field from '../ui/Field.jsx';
import Alert, { InlineError } from '../ui/Alert.jsx';
import SegmentedControl from '../ui/SegmentedControl.jsx';
import SectionLabel from '../ui/SectionLabel.jsx';
import {
  WORD_COUNT_ABSOLUTE_MAX,
  WORD_COUNT_OPTIONS,
  IMAGE_MODE_OPTIONS,
  IMAGE_COUNT_OPTIONS,
  TOC_OPTIONS,
  CTA_PLACEMENT_OPTIONS,
  CTA_MODE_OPTIONS,
  TOC_WARNING,
  BELOW_TOC_NEEDS_SIDEBAR,
  DEFAULT_FORM,
  formFromPreferences,
  unsupportedReason,
  buildContentPreferences,
  optionsWithCredits,
  STATS_TITLE,
  STATS_DESCRIPTION,
  statsOptions,
  statsChargeNote,
  showStatsOption,
  GRAPHS_TITLE,
  GRAPHS_DESCRIPTION,
  graphsOptions,
  showGraphsOption,
} from '../../lib/contentPreferences.js';

// A project's Content Preferences (images, TOC, CTA, stats, graphs, word count),
// shared by the Content Preferences step of "Create new pages" and by
// "Automated pages". Pre-filled from the project (server:
// lpb_projects.content_preferences); save() validates and writes them back.
// `credits` is the server's credits-per-page for the current selections
// (server/routes/credits.js), the same rules used when pages are generated.
export function useContentPreferences(projectId) {
  const [form, setForm] = useState(DEFAULT_FORM);
  const [capabilities, setCapabilities] = useState(null);
  const [credits, setCredits] = useState(null);
  const [publishMethod, setPublishMethod] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState({ field: '', message: '' });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await fetchContentPreferences(projectId);
        if (cancelled) return;
        setForm(formFromPreferences(data.contentPreferences));
        setCapabilities(data.capabilities);
        setPublishMethod(data.publishMethod);
      } catch (err) {
        if (!cancelled) setLoadError(err.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  useEffect(() => {
    if (loading) return undefined;
    const { value, error: formError } = buildContentPreferences(form, capabilities);
    if (formError) return undefined;
    let cancelled = false;
    estimateCredits(projectId, { contentPreferences: value })
      .then((c) => !cancelled && setCredits(c))
      .catch(() => !cancelled && setCredits(null));
    return () => {
      cancelled = true;
    };
  }, [projectId, form, capabilities, loading]);

  const set = (key) => (value) => {
    // The CTA below the TOC needs a sidebar TOC: switching the TOC back to
    // Default moves that CTA to the end of the article.
    setForm((f) => ({ ...f, [key]: value, ...(key === 'toc' && !['left', 'right'].includes(value) && f.ctaPlacement === 'below-toc' ? { ctaPlacement: 'end' } : {}) }));
    if (error.message) setError({ field: '', message: '' });
  };

  // -> true when saved; false with `error` set when the form is invalid.
  async function save() {
    const { value, error: formError, field } = buildContentPreferences(form, capabilities);
    if (formError) {
      setError({ field, message: formError });
      return false;
    }
    setError({ field: '', message: '' });
    await saveContentPreferences(projectId, value);
    return true;
  }

  return { form, set, capabilities, credits, publishMethod, loading, loadError, error, setError, save };
}

export default function ContentPreferencesForm({ prefs, disabled = false }) {
  const { form, set, capabilities, credits, error } = prefs;

  const withAvailability = (options, group) =>
    options.map((o) => {
      const reason =
        unsupportedReason(capabilities, group, o.value) ||
        (group === 'ctaPlacement' && o.value === 'below-toc' && !['left', 'right'].includes(form.toc) ? BELOW_TOC_NEEDS_SIDEBAR : null);
      return reason ? { ...o, disabled: true, title: reason } : o;
    });
  const floatingReason = unsupportedReason(capabilities, 'ctaPlacement', 'floating');

  return (
    <div className="space-y-7">
      <div>
        <SectionLabel icon={ImageIcon}>Images</SectionLabel>
        <SegmentedControl options={IMAGE_MODE_OPTIONS} value={form.imageMode} onChange={set('imageMode')} disabled={disabled} />
        {form.imageMode === 'custom' && (
          <div className="mt-3">
            <span className="block text-xs font-medium text-gray-600 mb-1.5">Images per page</span>
            <SegmentedControl options={optionsWithCredits(IMAGE_COUNT_OPTIONS, 'imageCount', credits?.componentCredits)} value={form.imageCount} onChange={set('imageCount')} disabled={disabled} />
          </div>
        )}
        {error.field === 'images' && <InlineError>{error.message}</InlineError>}
        <p className="text-xs text-gray-400 mt-1.5 leading-relaxed">
          {form.imageMode === 'custom'
            ? 'The first image represents the keyword and industry; any others illustrate key ideas from the article. Placement is chosen automatically. Each image adds roughly 30–60 seconds of generation time per page.'
            : form.imageMode === 'none'
              ? 'Pages are generated without images.'
              : 'Default keeps the standard behavior (no generated images).'}
        </p>
      </div>

      <div className="border-t border-gray-100 pt-6">
        <SectionLabel icon={ListTree}>Table of contents</SectionLabel>
        <SegmentedControl options={optionsWithCredits(withAvailability(TOC_OPTIONS, 'toc'), 'toc', credits?.componentCredits)} value={form.toc} onChange={set('toc')} disabled={disabled} />
        {error.field === 'toc' && <InlineError>{error.message}</InlineError>}
        <Alert tone="warning" className="mt-3">
          {TOC_WARNING}
        </Alert>
      </div>

      <div className="border-t border-gray-100 pt-6">
        <SectionLabel icon={MousePointerClick}>CTA placement</SectionLabel>
        <SegmentedControl options={optionsWithCredits(withAvailability(CTA_PLACEMENT_OPTIONS, 'ctaPlacement'), 'ctaPlacement', credits?.componentCredits)} value={form.ctaPlacement} onChange={set('ctaPlacement')} disabled={disabled} />
        {error.field === 'ctaPlacement' && <InlineError>{error.message}</InlineError>}
        {floatingReason && <p className="text-xs text-gray-400 mt-1.5">Sticky floating CTA is unavailable: {floatingReason}</p>}
        {form.ctaPlacement === 'below-toc' && (
          <p className="text-xs text-gray-400 mt-1.5 leading-relaxed">
            A CTA button stays under the TOC while readers scroll, and the full CTA stays at the end of the article. On phones only the end CTA is shown.
          </p>
        )}

        <span className="block text-xs font-medium text-gray-600 mt-4 mb-1.5">CTA type</span>
        <SegmentedControl options={optionsWithCredits(CTA_MODE_OPTIONS, 'ctaMode', credits?.componentCredits)} value={form.ctaMode} onChange={set('ctaMode')} disabled={disabled} />
        <p className="text-xs text-gray-400 mt-1.5 leading-relaxed">
          {form.ctaMode === 'interactive'
            ? "Adds a few questions based on the article and your company's verified services; every answer opens your website's contact page. If we can't verify your services or find your contact page, the standard CTA is used instead."
            : 'The standard call to action with your configured message and destination.'}
        </p>
      </div>

      {showStatsOption(capabilities) && (
        <div className="border-t border-gray-100 pt-6">
          <SectionLabel icon={ChartColumn}>{STATS_TITLE}</SectionLabel>
          <SegmentedControl options={optionsWithCredits(statsOptions(capabilities), 'stats', credits?.componentCredits)} value={form.stats} onChange={set('stats')} disabled={disabled} />
          {error.field === 'stats' && <InlineError>{error.message}</InlineError>}
          <p className="text-xs text-gray-400 mt-1.5 leading-relaxed">
            {STATS_DESCRIPTION}
            {!capabilities.stats.available ? ` ${capabilities.stats.reason}` : ''}
          </p>
        </div>
      )}

      {showGraphsOption(capabilities) && (
        <div className="border-t border-gray-100 pt-6">
          <SectionLabel icon={ChartLine}>{GRAPHS_TITLE}</SectionLabel>
          <SegmentedControl options={optionsWithCredits(graphsOptions(capabilities), 'graphs', credits?.componentCredits)} value={form.graphs} onChange={set('graphs')} disabled={disabled} />
          {error.field === 'graphs' && <InlineError>{error.message}</InlineError>}
          <p className="text-xs text-gray-400 mt-1.5 leading-relaxed">
            {GRAPHS_DESCRIPTION}
            {!capabilities.graphs.available ? ` ${capabilities.graphs.reason}` : ''}
          </p>
        </div>
      )}

      <div className="border-t border-gray-100 pt-6">
        <SectionLabel icon={FileText}>Word count</SectionLabel>
        <SegmentedControl
          options={WORD_COUNT_OPTIONS}
          value={form.wordCountOption}
          onChange={(v) => set('wordCountOption')(form.wordCountOption === v ? null : v)}
          disabled={disabled}
        />
        {form.wordCountOption === 'custom' && (
          <div className="grid grid-cols-2 gap-3 mt-3 max-w-xs">
            <Field
              label="Minimum"
              type="number"
              inputMode="numeric"
              min={100}
              max={WORD_COUNT_ABSOLUTE_MAX}
              step={1}
              placeholder="800"
              value={form.customMinWords}
              onChange={(e) => set('customMinWords')(e.target.value)}
              disabled={disabled}
            />
            <Field
              label="Maximum"
              type="number"
              inputMode="numeric"
              min={100}
              max={WORD_COUNT_ABSOLUTE_MAX}
              step={1}
              placeholder="4000"
              value={form.customMaxWords}
              onChange={(e) => set('customMaxWords')(e.target.value)}
              disabled={disabled}
            />
          </div>
        )}
        {error.field === 'wordCount' && <InlineError>{error.message}</InlineError>}
        <p className="text-xs text-gray-400 mt-1.5 leading-relaxed">
          {form.wordCountOption
            ? 'A target range for each generated page — not an exact word-count promise.'
            : `Defaults to a concise ~1,000–1,200 words per page. Maximum allowed: ${WORD_COUNT_ABSOLUTE_MAX.toLocaleString()} words.`}
        </p>
      </div>
    </div>
  );
}

// Credits per page for the current selections; with `pages`, also the total.
export function CreditsPerPage({ credits, pages = null }) {
  if (!credits) return null;
  return (
    <div className="text-sm text-gray-600">
      <p>
        Credits per page: <span className="font-semibold text-gray-900 tabular-nums">{credits.perPage}</span>
        {pages > 0 && (
          <>
            {' '}× {pages} page{pages === 1 ? '' : 's'} = <span className="font-semibold text-gray-900 tabular-nums">{(credits.perPage * pages).toLocaleString()}</span> credits
          </>
        )}
      </p>
      <p className="text-xs text-gray-400 mt-0.5">{credits.breakdown.map((b) => `${b.label} ${b.credits}`).join(' + ')}</p>
      {statsChargeNote(credits) && <p className="text-xs text-gray-400 mt-0.5">{statsChargeNote(credits)}</p>}
    </div>
  );
}
