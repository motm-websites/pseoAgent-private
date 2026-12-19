import multer from 'multer';
import Papa from 'papaparse';
import { supabase } from '../lib/supabase.js';
import { generatePlan } from './plannerAgent.js';
import { analyzeUserInput } from './inputAnalyzer.js';
import { readSiteProfile } from './readSite.js';
import { researchCompetitors } from './competitorResearch.js';
import { analyzeContentGaps } from './contentGapAnalysis.js';
import { makeProjectId } from '../lib/slug.js';
import { planPage } from './pagePlanner.js';
import { regeneratePiece } from './contentWriter.js';
import { refreshChartSpecs } from './statCharts.js';
import { intakeWebsiteUrl } from './websiteUrlIntake.js';
import { checkWebsiteReachable } from './websiteReachability.js';
import { readWebsiteSnapshot } from './websiteSnapshot.js';
import { extractResourcesFromSnapshot } from './resourceExtraction.js';
import { renderPageTsx, relativeImportPath, findToken } from './renderPage.js';
import { publishPage, fetchFileText, insertPageImport, insertOrReplaceRoute, commitFilesToRepo } from './publishPage.js';
import { deployViaVpsService, checkLive } from '../lib/deploy.js';
import { runExclusiveForProject } from '../lib/githubSync.js';
import { getContentForEntry, publishEntry, publishViaConnectedTargets, loadCompanyData, buildAiConfig, deletePseoEntry, republishStaticPagesToGithub } from './publishEntry.js';
import { validateWordCountTarget, ABSOLUTE_MAX_WORDS } from './wordCountTarget.js';
import { validateContentPreferences, readContentPreferences, projectCapabilities, checkPreferencesSupported } from './contentPreferences.js';
import { AI_MODELS, AI_PROVIDERS, validateProviderModel } from '../lib/aiProvider.js';
import { runScheduledPublishes } from './scheduler.js';
import { isAdminUser } from '../lib/admin.js';
import { createRouter } from '../lib/asyncHandler.js';
import {
  getPublishTargetsForProject,
  saveAndVerifyPublishTarget,
  deletePublishTarget,
  serializePublishTarget,
  verifyTargetCredentials,
  SUPPORTED_METHODS,
  DEPLOYMENT_METHODS,
  getVerifiedSourceTarget,
  getVerifiedDeploymentTarget,
  getVerifiedPublishTargets,
} from './publishTargets.js';
// startAutoRun() (plans a fresh calendar AND runs it, fire-and-forget, in one
// step) is no longer called from this file — POST /analyze-and-run now stops
// after planning (the mandatory keyword-review gate), and POST
// /finalize-keywords starts generation via startResumeRun() instead, since a
// freshly-finalized entry list is exactly what that function already knows
// how to run. startAutoRun()/runFreshAutoRun() are left intact and exported
// from autoRunner.js (still covered by autoRunner.test.js) — not deleted,
// simply unreferenced here for now.
import { startResumeRun, isAutoRunActive } from './autoRunner.js';
import { beginEntryPublish, endEntryPublish } from './entryLocks.js';
import { enqueuePublish, publishQueuePositions } from './publishQueue.js';
import { requestStop, clearStopRequest } from './runCancellation.js';

// A Stop click is remembered per project until something clears it. Batch
// runs clear it when they start; a page the user publishes, re-publishes or
// regenerates by hand is a new request too, so a Stop left over from earlier
// must not halt it (SCRUM-161). Never while a batch run is active: that run's
// Stop still has to land.
function clearStaleStop(projectId) {
  if (!isAutoRunActive(projectId)) clearStopRequest(projectId);
}
import { recheckEntryLive, RECHECK_COLUMNS } from './liveRecheck.js';
import { runUrlCheck, checkAllConnections } from './urlProbe.js';
import { planRerender } from './targetChoice.js';
import { captureSiteShell, saveSiteShell, loadSiteShell, rerenderSummary, staticPagesToRerender, ensureSiteShell, projectUsesShell, captureAllShells, retryPagesNotOnShell } from './siteShell.js';
import { isCreditAdmin } from '../billing/creditService.js';
import { pickSourceTarget, pickDeploymentTarget } from './publishTargets.js';
import { renderStaticHtmlPage, slugifyForFile } from './staticPageRenderer.js';
import { typedKeywordEntries, withFlags, planBatchKeywords, parseTypedKeywords } from './typedKeywords.js';
import { chargeSectionRewrite, checkBatchCredits, InsufficientCreditsError } from '../billing/creditCharge.js';

const router = createRouter();
const upload = multer({ storage: multer.memoryStorage() });

// Same local constant as publishPage.js/deploy.js — not exported from either,
// so duplicated here rather than threading a new export through for one use.
const DOMAIN_SUFFIX = 'b2botix.ai';

// DIAGNOSTIC (temporary — see the deploy-staleness investigation): the
// specific page path a redeploy currently isn't picking up, hardcoded here
// only for isolating that one incident. Not meant to be a general-purpose
// per-page live-check.
const DIAGNOSTIC_NEW_PAGE_PATH = '/b2b-lead-generation-for-manufacturing-companies';

// Per-entry in-flight guard: a double-click, a resubmitted request or two
// tabs must never publish the same page twice at once. The lock now lives in
// entryLocks.js so the publish queue and the auto-run share it.

const ENTRY_STATUSES = ['pending', 'approved', 'scheduled', 'published'];
// Only these are user-editable via PATCH — plan_id/project_id/user_id/id/
// created_at/scheduled_date/live_url/page_path are either identity columns
// or owned by a later phase (scheduler/publish) that doesn't exist yet.
// `word_count_target` (word-count-selector feature) is validated SEPARATELY
// below (validateWordCountTarget()) before being applied — unlike every
// other field here, it isn't just copied through verbatim from the request
// body, since a malformed value would otherwise silently corrupt prompt
// text/budget math several stages downstream.
const ENTRY_EDITABLE_FIELDS = ['keyword', 'topic', 'page_type', 'seo_notes', 'geo_notes', 'aeo_notes', 'status', 'word_count_target'];

// POST /api/pseo/intake-website-url — body { websiteUrl }
// Lightweight first-stage entry point for the future URL-first PSEO flow.
// It validates/normalizes the input without depending on any existing
// project-scoped state, so it can be used independently of the current LPB
// project-based pipeline.
router.post('/intake-website-url', async (req, res) => {
  const { websiteUrl } = req.body;
  if (!websiteUrl) return res.status(400).json({ error: 'websiteUrl is required' });

  try {
    const result = await intakeWebsiteUrl({ websiteUrl });
    res.json(result);
  } catch (err) {
    console.error('[pseo:intake-website-url] unhandled error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pseo/snapshot-website-url — body { websiteUrl }
// Second stage in the future URL-first PSEO flow: consumes the intake result
// and returns a lightweight website snapshot that later stages can build on.
router.post('/snapshot-website-url', async (req, res) => {
  const { websiteUrl } = req.body;
  if (!websiteUrl) return res.status(400).json({ error: 'websiteUrl is required' });

  try {
    const result = await readWebsiteSnapshot({ websiteUrl });
    res.json(result);
  } catch (err) {
    console.error('[pseo:snapshot-website-url] unhandled error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Never fabricates a name: prefers the caller's own explicit input, then the
// site's real <title>, then falls back to the bare hostname — a real,
// verifiable fact about the URL itself, never an invented company name.
// Exported (a tiny, pure, one-line-of-logic function) specifically so this
// exact fallback chain — the one piece of POST /external-projects' logic
// that has real edge-case behavior worth pinning down — is directly
// unit-testable without needing Supabase/network at all.
export function deriveExternalProjectName({ companyName, snapshotTitle, hostname } = {}) {
  return (companyName || snapshotTitle || hostname || '').trim();
}

// Validates + normalizes a request's optional aiProvider/aiModel into what
// gets persisted on the new lpb_projects row — extracted as a pure function
// (no Supabase/network I/O) specifically so this validation is directly
// unit-testable, same convention as deriveExternalProjectName() above.
// Omitting aiProvider entirely (an older/back-compat request) persists
// null/null, which aiProvider.js's generateText() already treats as "fall
// back to the env-based default" — never silently freezes "claude" onto a
// project that never actually chose it. An explicit aiProvider is validated
// against the central AI_MODELS registry (aiProvider.js) — never a scattered
// duplicate list — and rejected with a clear error a route can turn into a
// 400 rather than persisting a value that would later fail deep inside a
// pipeline run.
export function resolveProjectAiConfig({ aiProvider, aiModel } = {}) {
  if (aiProvider == null || aiProvider === '') {
    return { ok: true, ai_provider: null, ai_model: null };
  }
  const { valid, error } = validateProviderModel(aiProvider, aiModel);
  if (!valid) return { ok: false, error };
  return { ok: true, ai_provider: aiProvider, ai_model: aiModel || null };
}

// GET /api/pseo/ai-config — the AI provider/model registry the setup UI's
// selector renders from (never hardcoded client-side, so the frontend can
// never drift from aiProvider.js's own AI_MODELS). `keyConfigured` is a REAL,
// backend-verified fact (whether that provider's API key env var is actually
// set) — never a fabricated/guessed "available" status, and deliberately does
// NOT attempt to check remaining credits (that would mean a real, paid API
// call on every page load for no functional benefit) — the UI's own static
// copy ("Recommended for current testing" / "requires Anthropic credits")
// covers the credits nuance, this endpoint only ever answers "is a key
// present at all."
router.get('/ai-config', async (req, res) => {
  const providers = AI_PROVIDERS.map((id) => ({
    id,
    label: id === 'openai' ? 'OpenAI' : 'Claude',
    keyConfigured: id === 'openai' ? Boolean(process.env.OPENAI_API_KEY) : Boolean(process.env.ANTHROPIC_API_KEY),
    models: AI_MODELS[id],
  }));
  res.json({ providers });
});

// POST /api/pseo/external-projects — body { websiteUrl, companyName? }.
// Creates the minimum lpb_projects row needed to run the EXISTING PSEO
// pipeline against an arbitrary external website instead of an LPB-generated
// one (CLAUDE.md §14). Every other PSEO route below (plans/entries/
// gap-analysis/plan-page/write-content/render-page/publish/publish-batch/
// rerender/entry editor) already works against this project's id completely
// unchanged, since all of them are keyed off project_id, never off
// github_repo directly — this route is the ONLY new one this capability
// needed. `repl_id`/`github_repo`/`live_url`/`subdomain`/`app_dir` are all
// deliberately left null (their existing nullable defaults) — this project
// will never have a Replit app or a GitHub repo. readSite.js/publishEntry.js
// both branch on `source_url` being set to treat it as an external site
// (readSiteProfile() reads a live snapshot instead of a repo; publishEntry()
// skips GitHub/VPS publishing and returns the generated output instead).
router.post('/external-projects', async (req, res) => {
  const { websiteUrl, companyName, aiProvider, aiModel } = req.body;
  if (!websiteUrl) return res.status(400).json({ error: 'websiteUrl is required' });

  const aiConfigResult = resolveProjectAiConfig({ aiProvider, aiModel });
  if (!aiConfigResult.ok) return res.status(400).json({ error: aiConfigResult.error });

  const intakeResult = await intakeWebsiteUrl({ websiteUrl });
  if (intakeResult.status !== 'success') {
    return res.status(400).json({ error: 'Invalid websiteUrl', details: intakeResult.errors });
  }
  const { normalizedUrl } = intakeResult.data;

  // Refuse an address that doesn't lead to a real site (e.g. a domain with
  // ".agency" left off): otherwise every live check on this project fails.
  const reachable = await checkWebsiteReachable(normalizedUrl);
  if (!reachable.ok) {
    console.warn(`[pseo:external-projects] website check failed — url=${normalizedUrl} reason=${reachable.reason}`);
    return res.status(400).json({ error: reachable.error, stage: 'intake' });
  }

  // Best-effort only — a temporarily unreachable site (or one that only
  // returns a bare shell) shouldn't block creating the project; readSite.js
  // re-reads the live site fresh on every later PSEO call anyway (same
  // "always fresh, never cached" convention the GitHub-based path already
  // has), so a failed snapshot here only means today's default name falls
  // back further — never that the project can't be used at all.
  const snapshot = await readWebsiteSnapshot({ websiteUrl: normalizedUrl });
  const snapshotWarnings = [...(snapshot.warnings || []), ...(snapshot.errors || [])];

  const derivedName = deriveExternalProjectName({
    companyName,
    snapshotTitle: snapshot.data?.title,
    hostname: intakeResult.data.hostname,
  });
  if (!derivedName) {
    return res.status(400).json({ error: 'Could not determine a project name for this URL — pass companyName explicitly' });
  }

  console.log(`[pseo:external-projects] creating — url=${normalizedUrl} name="${derivedName}" userId=${req.user.id}`);

  let id;
  try {
    id = await makeProjectId(derivedName);
  } catch (err) {
    console.error('[pseo:external-projects] makeProjectId failed:', err);
    return res.status(500).json({ error: err.message });
  }

  const { data: project, error } = await supabase
    .from('lpb_projects')
    .insert({
      id,
      company_name: derivedName,
      source_url: normalizedUrl,
      user_id: req.user.id,
      ai_provider: aiConfigResult.ai_provider,
      ai_model: aiConfigResult.ai_model,
    })
    .select()
    .single();
  if (error) {
    console.error('[pseo:external-projects] Supabase insert into lpb_projects failed:', error);
    return res.status(500).json({ error: error.message });
  }

  console.log(`[pseo:external-projects] created — projectId=${project.id}`);
  res.json({ project, warnings: snapshotWarnings });
});

// PATCH /api/pseo/projects/:id/ai-config — body { aiProvider, aiModel? }.
// Lets a project's AI selection be changed AFTER creation (e.g. switching
// back to Claude once Anthropic credits are restored) — the setup flow only
// covers choosing it at creation time, but the selection is a plain project
// column, so updating it later is just a normal, validated write. Every
// later generation call for this project (getContentForEntry() via
// publishEntry.js's buildAiConfig()) reads it fresh from the DB each time, so
// this takes effect on the very next stage that runs — no cache to bust.
router.patch('/projects/:id/ai-config', async (req, res) => {
  const { id } = req.params;
  const { aiProvider, aiModel } = req.body || {};
  if (!aiProvider) return res.status(400).json({ error: 'aiProvider is required' });

  const { valid, error } = validateProviderModel(aiProvider, aiModel);
  if (!valid) return res.status(400).json({ error });

  const { data: project, error: updateError } = await supabase
    .from('lpb_projects')
    .update({ ai_provider: aiProvider, ai_model: aiModel || null })
    .eq('id', id)
    .eq('user_id', req.user.id)
    .select()
    .single();
  if (updateError || !project) {
    if (updateError) console.error('[pseo:ai-config] Supabase update failed:', updateError);
    return res.status(404).json({ error: 'project not found' });
  }

  console.log(`[pseo:ai-config] updated — projectId=${id} aiProvider=${aiProvider} aiModel=${aiModel || '(default)'}`);
  res.json({ project });
});

// Saves a validated contentPreferences value on the project. Returns
// { ok } or { ok: false, missingColumn } when the
// lpb_projects.content_preferences migration hasn't been applied yet.
async function saveContentPreferences(projectId, userId, value) {
  const { data, error } = await supabase
    .from('lpb_projects')
    .update({ content_preferences: value })
    .eq('id', projectId)
    .eq('user_id', userId)
    .select('id')
    .maybeSingle();
  if (error) {
    const missingColumn = error.code === 'PGRST204' || error.code === '42703' || /content_preferences/.test(error.message || '');
    console.error(`[pseo:content-preferences] save failed — projectId=${projectId}${missingColumn ? ' (column missing: apply supabase/schema.sql)' : ''}:`, error.message);
    return { ok: false, missingColumn, notFound: false };
  }
  return { ok: Boolean(data), missingColumn: false, notFound: !data };
}

// The project's authoritative publishing method — the verified deployment
// target (vercel/vps/wordpress) when one is connected, else the verified
// source target (github) — same precedence as publishViaConnectedTargets().
async function resolvePublishMethod(project) {
  const deployment = project.source_url ? await getVerifiedDeploymentTarget(project.id) : null;
  if (deployment) return deployment.method;
  return (await getVerifiedSourceTarget(project.id))?.method || null;
}

// GET /api/pseo/projects/:id/content-preferences — the saved preferences
// plus what the project's publishing method supports (drives which options
// the Content Preferences page enables).
router.get('/projects/:id/content-preferences', async (req, res) => {
  const { data: project, error } = await supabase.from('lpb_projects').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
  if (error || !project) return res.status(404).json({ error: 'project not found' });
  const method = await resolvePublishMethod(project);
  res.json({ contentPreferences: readContentPreferences(project), publishMethod: method, capabilities: projectCapabilities(method, project) });
});

// PUT /api/pseo/projects/:id/content-preferences — body { contentPreferences }
// (null/"default" values keep existing behavior). Validated, checked against
// the publishing method's capabilities (never trusting the UI), saved on the
// project, and the word count is applied to this project's pages that have
// not started yet. Never starts generation — only finalize-keywords does.
async function handleSaveContentPreferences(req, res) {
  const result = validateContentPreferences(req.body?.contentPreferences ?? null);
  if (!result.valid) return res.status(400).json({ error: `contentPreferences: ${result.error}` });
  const { data: project, error } = await supabase.from('lpb_projects').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
  if (error || !project) return res.status(404).json({ error: 'project not found' });
  const method = await resolvePublishMethod(project);
  const unsupported = checkPreferencesSupported(result.value, method, project);
  if (unsupported) return res.status(400).json({ error: unsupported });
  const saved = await saveContentPreferences(project.id, req.user.id, result.value);
  if (saved.missingColumn) return res.status(500).json({ error: 'Content preferences need a database update (lpb_projects.content_preferences) — apply supabase/schema.sql.' });
  if (!saved.ok) return res.status(404).json({ error: 'project not found' });
  const wordCountTarget = result.value?.wordCountTarget ?? null;
  const { error: wcError } = await supabase
    .from('lpb_pseo_entries')
    .update({ word_count_target: wordCountTarget })
    .eq('project_id', project.id)
    .eq('user_id', req.user.id)
    .eq('generation_status', 'idle');
  if (wcError) console.error('[pseo:content-preferences] applying word count to unstarted pages failed:', wcError.message);
  console.log(`[pseo:content-preferences] saved — projectId=${project.id} method=${method || 'none'} value=${JSON.stringify(result.value)}`);
  res.json({ contentPreferences: result.value, publishMethod: method, capabilities: projectCapabilities(method, project) });
}
router.put('/projects/:id/content-preferences', handleSaveContentPreferences);
router.patch('/projects/:id/content-preferences', handleSaveContentPreferences);

// POST /api/pseo/plans — body { projectId }
// Generates the next monthly PSEO plan for a project: pulls stored company
// context + prior months' keywords, calls the planner agent, and persists
// one lpb_pseo_plans row plus its lpb_pseo_entries rows. Phase 1 scaffold
// only — no scheduling/publish logic here yet, see CLAUDE.md §14.
router.post('/plans', async (req, res) => {
  // `keywordInput`/`pagesToGenerate` (both optional) — added for the "Add
  // Pages to Existing Project" flow (pages/PseoAgentAddPages.jsx): reuses
  // this same route rather than a second one, since everything else it
  // already does (existing-project lookup, next month_index, full-project
  // keyword dedupe, plan/entry insert) is exactly what that flow needs too.
  // Deliberately NOT shared with POST /analyze-and-run's own identical-
  // looking keywordInput/pageCount handling below in this file — that route
  // is untouched on purpose; a few duplicated lines here carry zero risk to
  // it, whereas extracting a shared helper would mean editing its body too.
  const { projectId, keywordInput, pagesToGenerate, aiSuggest } = req.body;
  // DIAGNOSTIC (temporary — see the PSEO-hang investigation): confirms the
  // request is even reaching this handler at all, and with what identity.
  console.log(`[pseo:plans] request received — projectId=${projectId} userId=${req.user?.id}`);

  try {
    if (!projectId) return res.status(400).json({ error: 'projectId is required' });

    // Scoped to the caller's own project — an id belonging to another user
    // 404s exactly like a nonexistent one, same convention as generate.js's
    // update-mode project lookup.
    const { data: project, error: projectError } = await supabase
      .from('lpb_projects')
      .select('*')
      .eq('id', projectId)
      .eq('user_id', req.user.id)
      .single();
    console.log(
      `[pseo:plans] project ownership check — found=${!!project} error=${projectError?.message || 'none'}`
    );
    if (projectError || !project) {
      return res.status(404).json({ error: 'project not found' });
    }

    // company_data/scraped_text live on lpb_generations, not lpb_projects —
    // pull them from this project's most recent generation, the same
    // plain-queries-plus-merge pattern projects.js already uses for
    // stage/thumbnail. Not scoped to mode="new" specifically — an update-mode
    // generation's company_data (raw free text) is still better context than
    // nothing if that's all that exists for this project.
    const { data: latestGeneration } = await supabase
      .from('lpb_generations')
      .select('company_data, scraped_text')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const { data: latestPlan, error: latestPlanError } = await supabase
      .from('lpb_pseo_plans')
      .select('month_index')
      .eq('project_id', projectId)
      .order('month_index', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestPlanError) {
      console.error('Supabase select from lpb_pseo_plans failed:', latestPlanError);
      return res.status(500).json({ error: latestPlanError.message });
    }
    const monthIndex = (latestPlan?.month_index || 0) + 1;

    // Only meaningful from month 2 onward, but harmless (and simpler) to always
    // fetch — reads state fresh from the DB rather than trusting anything held
    // in memory across requests.
    const { data: priorEntries, error: priorEntriesError } = await supabase
      .from('lpb_pseo_entries')
      .select('keyword, topic')
      .eq('project_id', projectId);
    if (priorEntriesError) {
      console.error('Supabase select from lpb_pseo_entries failed:', priorEntriesError);
      return res.status(500).json({ error: priorEntriesError.message });
    }
    const existingKeywords = (priorEntries || []).map((e) => e.keyword).filter(Boolean);

    // "Add Pages to Existing Project" (pages/PseoAgentAddPages.jsx): a page
    // count the user picked for this batch, same clamp POST /analyze-and-run
    // already uses for UI consistency. Undefined/omitted (every existing
    // caller of this route, e.g. the original "generate a monthly plan"
    // flow) falls back to 5, matching generatePlan()'s own historical
    // default for this argument (previously always passed as `null`).
    const pageCount = Math.min(20, Math.max(1, Number(pagesToGenerate) || 5));
    const trimmedKeywordInput = keywordInput && String(keywordInput).trim();
    const aiConfig = buildAiConfig(project);

    // Typed keywords are always saved exactly as written; with "Also let AI
    // suggest more keywords" ticked, the AI only adds keywords on top
    // (typedKeywords.js planBatchKeywords()). An empty box: AI discovery.
    const aiPlan = async (typedKeywords, count) => {
      const rawInput = typedKeywords ? typedKeywords.join(', ') : null;
      let inputAnalysis = null;
      let gapAnalysis = null;
      if (rawInput) {
        try {
          console.log(`[pseo:plans] analyzing typed keywords as a seed for AI suggestions — projectId=${projectId} input="${rawInput}"`);
          inputAnalysis = await analyzeUserInput(rawInput, aiConfig);
        } catch (err) {
          console.error('[pseo:plans] analyzeUserInput failed unexpectedly — suggesting from the site instead:', err);
        }
      }
      if (!inputAnalysis) {
        try {
          const siteProfile = await readSiteProfile(project);
          gapAnalysis = await analyzeContentGaps({ project, siteProfile, existingEntries: priorEntries || [] });
          console.log(
            `[pseo:plans] gap analysis complete — candidates=${gapAnalysis.candidateTopics.length} ` +
              `contentGaps=${gapAnalysis.contentGaps.length} keywordOpportunities=${gapAnalysis.keywordOpportunities.length}`
          );
        } catch (err) {
          console.error('[pseo:plans] gap analysis failed unexpectedly — continuing without it:', err);
        }
      }
      // The typed keywords are passed as existing ones, so the AI suggests different pages.
      const avoid = [...existingKeywords, ...(typedKeywords || [])];
      console.log(`[pseo:plans] calling generatePlan — monthIndex=${monthIndex} existingKeywords=${avoid.length} pageCount=${count} seededByTypedKeywords=${!!inputAnalysis}`);
      const suggested = await generatePlan(
        {
          company_name: project.company_name,
          live_url: project.live_url,
          company_data: latestGeneration?.company_data || null,
          scraped_text: latestGeneration?.scraped_text || null,
        },
        monthIndex,
        avoid,
        gapAnalysis,
        count,
        inputAnalysis ? { rawInput, analyzed: inputAnalysis } : null,
        aiConfig
      );
      console.log(`[pseo:plans] generatePlan returned — entryCount=${suggested.length}`);
      return suggested;
    };

    let planned;
    try {
      planned = await planBatchKeywords({ text: trimmedKeywordInput, aiSuggest: Boolean(aiSuggest), existing: existingKeywords, aiPlan, aiCount: pageCount });
    } catch (err) {
      console.error('[pseo:plans] generatePlan threw:', err);
      return res.status(502).json({ error: `Planner agent failed: ${err.message}` });
    }
    console.log(
      `[pseo:plans] keywords — projectId=${projectId} path=${planned.path || 'error'} typed=${planned.typedCount} aiSuggest=${Boolean(aiSuggest)} ` +
        `aiAdded=${planned.aiAdded ?? 0} removed=${planned.removed?.length ?? 0}${planned.aiError ? ` aiError="${planned.aiError}"` : ''}${planned.error ? ` error="${planned.error}"` : ''}`
    );
    if (planned.error) return res.status(400).json({ error: planned.error, removed: planned.removed || [] });
    const entries = planned.entries;

    console.log(`[pseo:plans] inserting lpb_pseo_plans row — monthIndex=${monthIndex}`);
    const { data: plan, error: planError } = await supabase
      .from('lpb_pseo_plans')
      .insert({ project_id: projectId, user_id: req.user.id, month_index: monthIndex, status: 'draft' })
      .select()
      .single();
    if (planError) {
      console.error('Supabase insert into lpb_pseo_plans failed:', planError);
      return res.status(500).json({ error: planError.message });
    }
    console.log(`[pseo:plans] plan inserted — planId=${plan.id}, inserting ${entries.length} entries`);

    const { data: insertedEntries, error: entriesError } = await supabase
      .from('lpb_pseo_entries')
      .insert(
        entries.map((entry) => ({
          plan_id: plan.id,
          project_id: projectId,
          user_id: req.user.id,
          keyword: entry.keyword,
          exact_keyword: entry.exact_keyword || null,
          topic: entry.topic,
          page_type: entry.page_type,
          seo_notes: entry.seo_notes,
          geo_notes: entry.geo_notes,
          aeo_notes: entry.aeo_notes,
          status: 'pending',
        }))
      )
      .select();
    if (entriesError) {
      console.error('Supabase insert into lpb_pseo_entries failed:', entriesError);
      return res.status(500).json({ error: entriesError.message, plan });
    }
    console.log(`[pseo:plans] entries inserted — count=${insertedEntries.length}, responding 200`);

    res.json({ plan, entries: withFlags(insertedEntries, entries), removed: planned.removed, warnings: planned.warnings, keywordPath: planned.path, aiAdded: planned.aiAdded });
  } catch (err) {
    // DIAGNOSTIC: catch-all so an unexpected throw anywhere above (a bug, a
    // client library throwing instead of returning {error}, etc.) can never
    // leave the request hanging with no response and no server-side trace.
    console.error('[pseo:plans] unhandled error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    }
  }
});

// GET /api/pseo/plans/:projectId — all plans + their entries for a project,
// user-scoped, ordered by month_index. Always reads from the DB rather than
// any in-memory state, so progress is fully persistent across arbitrarily
// long gaps between sessions.
router.get('/plans/:projectId', async (req, res) => {
  const { projectId } = req.params;

  const { data: plans, error: plansError } = await supabase
    .from('lpb_pseo_plans')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .order('month_index', { ascending: true });
  if (plansError) {
    console.error('Supabase select from lpb_pseo_plans failed:', plansError);
    return res.status(500).json({ error: plansError.message });
  }

  if (!plans.length) {
    return res.json([]);
  }

  const { data: entries, error: entriesError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .in(
      'plan_id',
      plans.map((p) => p.id)
    )
    .eq('user_id', req.user.id)
    // Excludes permanently-deleted entries (Feature 1's soft-delete —
    // generation_status='deleted', DELETE /entries/:id/permanent below) —
    // this is the Content Plan view every plan/entry normally shows in, so
    // a deleted page must never keep appearing here as if it were still a
    // real, active entry.
    .neq('generation_status', 'deleted')
    .order('created_at', { ascending: true });
  if (entriesError) {
    console.error('Supabase select from lpb_pseo_entries failed:', entriesError);
    return res.status(500).json({ error: entriesError.message });
  }

  const entriesByPlan = new Map();
  for (const entry of entries) {
    if (!entriesByPlan.has(entry.plan_id)) entriesByPlan.set(entry.plan_id, []);
    entriesByPlan.get(entry.plan_id).push(entry);
  }

  res.json(plans.map((plan) => ({ ...plan, entries: entriesByPlan.get(plan.id) || [] })));
});

// GET /api/pseo/published-pages/:projectId — read-only listing of every
// page a publish actually completed for, across ALL of a project's plans,
// for the "Published Pages" view. No Claude calls — a plain Supabase read
// plus an in-process merge for each entry's plan month_index, same
// "plain-queries-plus-merge" convention as GET /plans/:projectId above
// rather than a PostgREST embedded join.
//
// Filters on `generation_status`, NOT the coarser `status` column —
// deliberate, and load-bearing. decidePublishVerificationOutcome()
// (publishEntry.js) only ever sets `status: 'published'` on a CONFIRMED
// live result; its 'committed' outcome (a publish that succeeded but whose
// live-check timed out/was inconclusive) writes generation_status alone and
// leaves `status` untouched — so filtering on `status` would silently drop
// every committed-but-unconfirmed page from this list. generation_status is
// also the one field every one of the 4 publish adapters (GitHub, Vercel,
// VPS, WordPress) converges on through that same shared decision function,
// so this one filter covers all of them with no per-method branching.
router.get('/published-pages/:projectId', async (req, res) => {
  const { projectId } = req.params;
  console.log(`[pseo:published-pages] request received — projectId=${projectId} userId=${req.user?.id}`);

  // Same ownership check as every other route above — an id belonging to
  // another user 404s exactly like a nonexistent one.
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entries, error: entriesError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .in('generation_status', ['live', 'committed']);
  if (entriesError) {
    console.error('[pseo:published-pages] Supabase select from lpb_pseo_entries failed:', entriesError);
    return res.status(500).json({ error: entriesError.message });
  }

  if (!entries.length) {
    console.log(`[pseo:published-pages] none found — projectId=${projectId}`);
    return res.json({ pages: [], total: 0 });
  }

  // month_index lives on lpb_pseo_plans, not the entry itself — one extra
  // query plus a Map lookup, same pattern as GET /plans/:projectId's own
  // entries-by-plan merge above, not a join.
  const planIds = [...new Set(entries.map((e) => e.plan_id).filter(Boolean))];
  const { data: plans, error: plansError } = await supabase
    .from('lpb_pseo_plans')
    .select('id, month_index')
    .in('id', planIds);
  if (plansError) {
    console.error('[pseo:published-pages] Supabase select from lpb_pseo_plans failed:', plansError);
    return res.status(500).json({ error: plansError.message });
  }
  const monthIndexByPlanId = new Map((plans || []).map((p) => [p.id, p.month_index]));

  // published_at/verified_at are only ever set by decidePublishVerificationOutcome()'s
  // 'live' branch (publishEntry.js) — both stay null for a merely-'committed'
  // entry, which is exactly the "not confirmed live yet" signal the UI needs
  // to show instead of a live date. Falls back to created_at only for
  // display ordering, never presented as a real publish date.
  // liveUrl is passed through EXACTLY as stored — never derived/guessed
  // here — and is null for a 'committed' entry (decidePublishVerificationOutcome()
  // never writes live_url on that outcome), so the frontend has nothing to
  // link to except a real, independently-verified URL.
  const pages = entries
    .map((e) => ({
      id: e.id,
      keyword: e.keyword,
      title: e.generated_content?.meta?.title || e.keyword,
      liveUrl: e.live_url,
      pagePath: e.page_path,
      status: e.status,
      generationStatus: e.generation_status,
      pageType: e.page_type,
      monthIndex: monthIndexByPlanId.get(e.plan_id) ?? null,
      datePublished: e.published_at || null,
      verifiedAt: e.verified_at || null,
      creditsUsed: e.credits_used ?? null,
      sortDate: e.published_at || e.created_at,
    }))
    .sort((a, b) => new Date(b.sortDate) - new Date(a.sortDate))
    .map(({ sortDate, ...page }) => page);

  console.log(`[pseo:published-pages] found ${pages.length} page(s) — projectId=${projectId}`);
  res.json({ pages, total: pages.length });
});

// Validates an IANA timezone name via Intl itself rather than a lookup
// table — Intl.DateTimeFormat throws RangeError for anything it doesn't
// recognize, which is exactly the check needed here.
function isValidTimezone(tz) {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function serializeSchedule(row, projectId) {
  return {
    projectId: row?.project_id ?? projectId,
    autoPublishEnabled: row?.auto_publish_enabled ?? false,
    pagesPerDay: row?.pages_per_day ?? 1,
    publishHour: row?.publish_hour ?? 9,
    timezone: row?.timezone ?? 'UTC',
    lastRunDate: row?.last_run_date ?? null,
  };
}

// POST /api/pseo/schedule — body { projectId, autoPublishEnabled,
// pagesPerDay, publishHour?, timezone? }. Upserts this project's auto-publish
// schedule (one row per project — see schema.sql's lpb_pseo_schedule and
// CLAUDE.md §14 for why per-project rather than per-plan). User+project
// scoped like every other route above.
router.post('/schedule', async (req, res) => {
  const { projectId, autoPublishEnabled, pagesPerDay, publishHour, timezone } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const pagesPerDayNum = Number(pagesPerDay);
  if (!Number.isInteger(pagesPerDayNum) || pagesPerDayNum < 1) {
    return res.status(400).json({ error: 'pagesPerDay must be a positive integer' });
  }
  const publishHourNum = publishHour === undefined || publishHour === null || publishHour === '' ? 9 : Number(publishHour);
  if (!Number.isInteger(publishHourNum) || publishHourNum < 0 || publishHourNum > 23) {
    return res.status(400).json({ error: 'publishHour must be an integer between 0 and 23' });
  }
  const tz = timezone || 'UTC';
  if (!isValidTimezone(tz)) {
    return res.status(400).json({ error: `"${tz}" is not a valid timezone` });
  }

  const { data, error } = await supabase
    .from('lpb_pseo_schedule')
    .upsert(
      {
        project_id: projectId,
        user_id: req.user.id,
        auto_publish_enabled: Boolean(autoPublishEnabled),
        pages_per_day: pagesPerDayNum,
        publish_hour: publishHourNum,
        timezone: tz,
      },
      { onConflict: 'project_id' }
    )
    .select()
    .single();
  if (error) {
    console.error('[pseo:schedule] Supabase upsert into lpb_pseo_schedule failed:', error);
    return res.status(500).json({ error: error.message });
  }

  console.log(
    `[pseo:schedule] saved — projectId=${projectId} enabled=${data.auto_publish_enabled} pagesPerDay=${data.pages_per_day} publishHour=${data.publish_hour} timezone=${data.timezone}`
  );
  res.json(serializeSchedule(data));
});

// GET /api/pseo/schedule/:projectId — returns this project's current
// schedule, or sensible all-off defaults if none has been saved yet, so the
// frontend never has to special-case "no row exists yet".
router.get('/schedule/:projectId', async (req, res) => {
  const { projectId } = req.params;

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data, error } = await supabase
    .from('lpb_pseo_schedule')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .maybeSingle();
  if (error) {
    console.error('[pseo:schedule] Supabase select from lpb_pseo_schedule failed:', error);
    return res.status(500).json({ error: error.message });
  }

  res.json(serializeSchedule(data, projectId));
});

// POST /api/pseo/run-scheduler — admin-only manual trigger. Runs the FULL
// auto-publish sweep once, across every project with auto-publish enabled
// system-wide (not scoped to the caller's own projects) — exactly what the
// setInterval timer in server/index.js does on its own tick, just on-demand,
// so the scheduler can be tested right after a deploy without waiting for
// the timer (see CLAUDE.md §14). Gated behind isAdminUser() specifically
// because this endpoint has no project scoping at all — without the gate,
// any signed-in user could trigger real publishes (git commits + deploys)
// against ANY user's project, not just their own.
router.post('/run-scheduler', async (req, res) => {
  if (!isAdminUser(req.user.id)) {
    return res.status(403).json({ error: 'admin only' });
  }
  console.log(`[pseo:run-scheduler] manually triggered by userId=${req.user.id}`);
  try {
    await runScheduledPublishes();
    res.json({ ok: true });
  } catch (err) {
    // runScheduledPublishes() is designed to never throw (every project is
    // individually try/caught) — this is only a safety net for a genuinely
    // unexpected bug, same convention as every other route's catch-all above.
    console.error('[pseo:run-scheduler] unhandled error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pseo/read-site — body { projectId }. Test endpoint for the
// "read the site" agent (step 1 of the page-generation pipeline, CLAUDE.md
// §14) — just runs readSiteProfile() and returns whatever it found. Does NOT
// persist the profile anywhere or trigger any further step; that wiring is
// deliberately deferred until the profile shape itself has been reviewed.
router.post('/read-site', async (req, res) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  // Same ownership check as POST /plans above — an id belonging to another
  // user 404s exactly like a nonexistent one.
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  try {
    const profile = await readSiteProfile(project);
    res.json(profile);
  } catch (err) {
    // readSiteProfile is designed to never throw (it degrades to a partial
    // profile with `errors` populated instead) — this is only a safety net
    // for a genuinely unexpected bug, same convention as POST /plans' own
    // catch-all above.
    console.error('[pseo:read-site] unhandled error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pseo/research — body { keyword }. Test endpoint for the
// "competitor research" agent (step 2 of the page-generation pipeline,
// CLAUDE.md §14) — just runs researchCompetitors() and returns whatever it
// found. Takes a raw keyword string, not a project/entry id, since this is
// standalone testing before it's wired into the plan-entry flow; no
// persistence, no chaining into any further step.
router.post('/research', async (req, res) => {
  const { keyword } = req.body;
  if (!keyword) return res.status(400).json({ error: 'keyword is required' });

  try {
    const result = await researchCompetitors(keyword);
    res.json(result);
  } catch (err) {
    // researchCompetitors is designed to never throw (it degrades to the
    // same shape with `errors` populated instead) — this is only a safety
    // net for a genuinely unexpected bug, same convention as the other test
    // endpoints above.
    console.error('[pseo:competitor] unhandled error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pseo/gap-analysis — body { projectId }. Test endpoint for the
// Content Gap Analysis stage (contentGapAnalysis.js, CLAUDE.md §14) — runs
// readSiteProfile() + analyzeContentGaps() for a project's CURRENT prior
// entries and returns the structured result, same "test endpoint only, no
// persistence, no chaining" convention as /read-site, /research, /plan-page
// above. This is also exactly what POST /plans (above) now runs internally
// before calling the planner — useful for inspecting the evidence a plan
// generation would actually receive without spending the planner's own
// Claude call.
router.post('/gap-analysis', async (req, res) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: priorEntries, error: priorEntriesError } = await supabase
    .from('lpb_pseo_entries')
    .select('keyword, topic')
    .eq('project_id', projectId);
  if (priorEntriesError) {
    console.error('[pseo:gap-analysis] Supabase select from lpb_pseo_entries failed:', priorEntriesError);
    return res.status(500).json({ error: priorEntriesError.message });
  }

  try {
    const siteProfile = await readSiteProfile(project);
    const gapAnalysis = await analyzeContentGaps({ project, siteProfile, existingEntries: priorEntries || [] });
    res.json({ siteProfile, gapAnalysis });
  } catch (err) {
    // analyzeContentGaps() is designed to never throw (it degrades to an
    // empty result with `errors` populated instead) — this is only a safety
    // net for a genuinely unexpected bug, same convention as the other test
    // endpoints above.
    console.error('[pseo:gap-analysis] unhandled error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pseo/plan-page — body { projectId, entryId }. Test endpoint for
// the "page planner" agent (step 3 of the page-generation pipeline, CLAUDE.md
// §14) — chains step 1 (read-site) -> step 2 (competitor research, honoring
// PSEO_RESEARCH_FIXTURE) -> step 3 (page planner) for one real plan entry and
// returns all three so a bad blueprint can be traced back to bad input from
// an earlier step. No persistence, no chaining into content writing/page
// creation.
router.post('/plan-page', async (req, res) => {
  const { projectId, entryId } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  // Scoped to the caller's own project — same convention as every other
  // route above.
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  // Scoped to both this project AND this user, not just the user — an entry
  // id that's real but belongs to a different project than projectId still
  // 404s, same don't-leak-which-part-was-wrong principle as elsewhere.
  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  // company_data lives on lpb_generations, not lpb_projects — same lookup as
  // POST /plans above.
  const { data: latestGeneration } = await supabase
    .from('lpb_generations')
    .select('company_data')
    .eq('project_id', projectId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  try {
    const siteProfile = await readSiteProfile(project);
    const competitorInsights = await researchCompetitors(entry.keyword);
    const blueprint = await planPage({
      entry,
      companyData: latestGeneration?.company_data || null,
      siteProfile,
      competitorInsights,
      aiConfig: buildAiConfig(project),
    });
    res.json({ siteProfile, competitorInsights, blueprint });
  } catch (err) {
    // Unlike readSiteProfile()/researchCompetitors(), planPage() is designed
    // to THROW on a malformed blueprint rather than degrade to a partial
    // result (a broken blueprint isn't safely usable by a content-writing
    // step) — so a genuine failure here is expected to be possible, not just
    // an unexpected-bug safety net. Same 502 convention as POST /plans'
    // "Planner agent failed" for an AI-call failure.
    console.error('[pseo:page-planner] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/write-content — body { projectId, entryId, regenerate? }.
// Test endpoint for the "content writer" agent (step 4 of the
// page-generation pipeline, CLAUDE.md §14) — chains steps 1 -> 2 -> 3 -> 4
// for one real plan entry via getContentForEntry(), which reuses this
// entry's saved generated_content/page_blueprint instead of re-running the
// expensive chain unless regenerate is true or nothing's saved yet. When it
// DOES run the full chain, this runs 3 Claude-heavy steps plus a per-section
// content-writing loop (each section, the FAQ, and the answer-first block
// are all their own streaming call), so expect that path to take several
// minutes, not seconds — that's normal, not a hang. No template rendering,
// no page creation/deploy.
router.post('/write-content', async (req, res) => {
  const { projectId, entryId, regenerate } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  try {
    const { blueprint, content, usedSavedContent } = await getContentForEntry({
      project,
      entry,
      regenerate: Boolean(regenerate),
      logTag: '[pseo:content-writer]',
    });
    res.json({ blueprint, content, usedSavedContent });
  } catch (err) {
    // writePageContent() itself never throws (a bad section/FAQ/answer-first
    // block degrades to an inline error marker instead) — a throw reaching
    // here almost certainly came from planPage()'s own malformed-blueprint
    // check, same as POST /plan-page's catch above.
    console.error('[pseo:content-writer] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/render-page — body { projectId, entryId, regenerate? }.
// Test endpoint for the deterministic .tsx renderer (step 6 of the
// page-generation pipeline, CLAUDE.md §14) — chains steps 1 -> 2 -> 3 -> 4 ->
// 6 for one real plan entry and returns the generated source for review, via
// getContentForEntry() for steps 1-4 (reuses saved content unless regenerate
// is true or nothing's saved yet — see that function's own comment).
// renderPageTsx() itself makes NO Claude call (deterministic, from a fixed
// template). Does NOT write the file to the repo, register a route, or
// deploy anything — see POST /publish below for the step that actually does.
router.post('/render-page', async (req, res) => {
  const { projectId, entryId, regenerate } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  try {
    const { siteProfile, blueprint, content, usedSavedContent } = await getContentForEntry({
      project,
      entry,
      regenerate: Boolean(regenerate),
      logTag: '[pseo:render-page]',
    });
    const rendered = renderPageTsx({
      content,
      blueprint,
      siteProfile,
      entry,
      slug: entry.keyword,
      companyName: project.company_name,
    });
    res.json({ ...rendered, usedSavedContent });
  } catch (err) {
    // renderPageTsx() itself is synchronous and never throws (no I/O, no
    // Claude call) — a throw reaching here came from one of the earlier
    // steps, same as POST /write-content's catch above.
    console.error('[pseo:render-page] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/publish — body { projectId, entryId, regenerate? }. Puts the
// page in its site's publish queue (publishQueue.js) and answers straight
// away with 202 { queued, alreadyQueued, position }. The queue then runs the
// full "keyword -> live page" pipeline (publishEntry(): content, quality
// gate, commit, site rebuild, live check) and writes the outcome to the page
// row, which the UI polls. Re-publishing a page with saved content is still
// free (no AI) unless regenerate is true.
//
// Before, this request stayed open for the whole publish (up to ~15 min with
// rebuild retries and the live check). A browser or proxy giving up, then a
// second click, gave "This page already has a publish in progress"; many
// clicks for one site each started their own full site rebuild. Clicking a
// page that is already queued or publishing is now just "already in queue".
async function loadOwnedProjectAndEntryIds(req, projectId, entryIds) {
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) return { project: null, entryIds: [] };
  const { data: rows } = await supabase
    .from('lpb_pseo_entries')
    .select('id')
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .in('id', entryIds);
  return { project, entryIds: (rows || []).map((r) => r.id) };
}

function queueAnswer(entryId, outcome) {
  return {
    entryId,
    queued: true,
    alreadyQueued: outcome.alreadyQueued,
    publishing: outcome.state?.state === 'running',
    position: outcome.state?.position ?? null,
    message: outcome.alreadyQueued ? 'This page is already in the publish queue.' : 'Added to the publish queue.',
  };
}

router.post('/publish', async (req, res) => {
  const { projectId, entryId, regenerate } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  const owned = await loadOwnedProjectAndEntryIds(req, projectId, [entryId]);
  if (!owned.project) return res.status(404).json({ error: 'project not found' });
  if (!owned.entryIds.includes(entryId)) return res.status(404).json({ error: 'entry not found' });

  clearStaleStop(projectId);
  try {
    const outcome = await enqueuePublish({ projectId, entryId, userId: req.user.id, regenerate });
    res.status(202).json(queueAnswer(entryId, outcome));
  } catch (err) {
    console.error('[pseo:publish] could not queue the page:', err);
    res.status(500).json({ error: `Could not add the page to the publish queue: ${err.message}` });
  }
});

// POST /api/pseo/publish-batch — body { projectId, entryIds: [...],
// regenerate? }. Queues every page, in the given order, in the same per-site
// publish queue as POST /publish, and answers straight away. Results land on
// each page row (the UI polls them).
router.post('/publish-batch', async (req, res) => {
  const { projectId, entryIds, regenerate } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });
  if (!Array.isArray(entryIds) || !entryIds.length) {
    return res.status(400).json({ error: 'entryIds must be a non-empty array' });
  }

  const owned = await loadOwnedProjectAndEntryIds(req, projectId, entryIds);
  if (!owned.project) return res.status(404).json({ error: 'project not found' });

  clearStaleStop(projectId);
  const results = [];
  for (const entryId of entryIds) {
    if (!owned.entryIds.includes(entryId)) {
      results.push({ entryId, queued: false, error: 'entry not found' });
      continue;
    }
    try {
      results.push(queueAnswer(entryId, await enqueuePublish({ projectId, entryId, userId: req.user.id, regenerate })));
    } catch (err) {
      results.push({ entryId, queued: false, error: err.message });
    }
  }
  console.log(`[pseo:publish-batch] queued ${results.filter((r) => r.queued).length}/${entryIds.length} page(s) — projectId=${projectId}`);
  res.status(202).json({ results, queuedCount: results.filter((r) => r.queued).length });
});

// POST /api/pseo/rerender — body { projectId, entryId }. Lightweight
// companion to POST /publish above, for fast design iteration: re-renders +
// re-publishes an entry using ONLY its already-saved generated_content/
// page_blueprint — never regenerates, and errors clearly (400, not a
// confusing downstream failure) if nothing's saved yet. This is the
// endpoint to hit repeatedly while tweaking renderPage.js/publishPage.js
// styling on a page whose content is already right, since it can never
// accidentally spend a Claude/SerpAPI call.
//
// FIX (was the real bug this dispatch mirrors publishEntry() to fix): this
// used to call publishPage() directly, which requires project.github_repo —
// always null for a §16 external-website project, so re-rendering any
// external-project entry crashed with "project has no github_repo — has
// github_sync ever succeeded for it?" even though the project was never
// supposed to have one. Same target-aware dispatch as publishEntry() now:
// a verified external target (lpb_pseo_publish_targets) always wins over
// publishPage(), and publishViaConnectedTargets() (publishEntry.js) does the
// commit + independent live-check + bookkeeping in exactly the same way
// POST /publish/POST /publish-batch/the auto-runner already get it — never a
// second, hand-copied version of that sequence. An external project with NO
// verified target gets a clear, actionable error instead of either crashing
// or silently doing nothing.
router.post('/rerender', async (req, res) => {
  const { projectId, entryId } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  if (!beginEntryPublish(entryId)) {
    return res.status(409).json({ error: 'This page already has a publish in progress — please wait for it to finish before trying again.' });
  }
  try {
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  if (!entry.generated_content) {
    return res.status(400).json({
      error: 'No saved content for this entry yet — run POST /publish (or /write-content, /render-page) at least once before using /rerender.',
    });
  }
  try {
    console.log(`[pseo:rerender] using saved content (no Claude calls) — entryId=${entry.id}`);

    // FIX: siteProfile now computed once, up front, and threaded into
    // publishViaConnectedTargets() — real bug found via a live re-publish
    // test (CLAUDE.md's VPS/SFTP site-aware rendering pass): this route
    // used to only compute siteProfile AFTER the connected-target branch
    // had already returned, so a verified VPS/SFTP (or any connected)
    // target's own re-render always ran with siteProfile=undefined,
    // silently disabling the whole captured-header/footer/stylesheet
    // chrome-wrapped render path (staticPageRenderer.js) every single time
    // this endpoint — the one the "Re-publish"/"Publish changes" UI
    // buttons call — was used. publishEntry() (the function POST /publish
    // and the auto-runner use) already did this correctly; this route
    // just hadn't been kept in sync with it. readSiteProfile() itself is
    // cheap and never throws (no Claude/SerpAPI call), so computing it
    // unconditionally here costs nothing for the normal LPB/GitHub path,
    // which already called it at this same point anyway.
    const siteProfile = await readSiteProfile(project);

    const targetResult = await publishViaConnectedTargets({
      project,
      entry,
      content: entry.generated_content,
      blueprint: entry.page_blueprint,
      siteProfile,
      logTag: '[pseo:rerender]',
    });
    if (targetResult) {
      return res.json({ ...targetResult, usedSavedContent: true });
    }

    if (project.source_url) {
      // An external project with no verified target at all — never a
      // github_repo to fall back to, so this is where the old bug actually
      // surfaced. A clear, actionable error instead of publishPage()'s
      // github_repo-specific message, which doesn't fit this case.
      return res.status(400).json({
        error:
          'This project has no verified publishing target connected. Connect and verify a GitHub repository for it (POST /api/pseo/publish-targets/verify, then save it) before publishing.',
      });
    }

    const rendered = renderPageTsx({
      content: entry.generated_content,
      blueprint: entry.page_blueprint,
      siteProfile,
      entry,
      slug: entry.keyword,
      companyName: project.company_name,
    });
    const publishResult = await publishPage({ project, rendered, entry, siteProfile, content: entry.generated_content });
    res.json({ ...publishResult, usedSavedContent: true });
  } catch (err) {
    console.error('[pseo:rerender] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
  } finally {
    endEntryPublish(entryId);
  }
});

// POST /api/pseo/regenerate — body { projectId, entryId, feedback? }. The
// "Regenerate" feature (Feature 2) — regenerates the SAME entry/keyword
// with a genuinely NEW attempt at the content, distinct from both
// POST /rerender above (never regenerates — reuses saved content verbatim)
// and a plain POST /publish?regenerate=true (blindly re-rolls with no
// feedback of any kind). Always intelligent: publishEntry()'s
// `intelligentRegenerate: true` flag makes it analyze the entry's CURRENT
// content (regenerateAnalysis.js, reusing seoValidation.js's own
// validatePage() as the "what's wrong" engine) and seed the regeneration
// with that analysis — `feedback` (optional free text) is ADDITIONAL to
// that automatic analysis, never a replacement for it, so a blank feedback
// field still produces a genuinely improved attempt rather than a blind
// re-roll (this feature's own explicit, critical requirement).
//
// Same entry id throughout — never creates a second lpb_pseo_entries row
// for the same keyword; the existing entry IS the page's identity, both
// before and after this call. Reuses publishEntry()'s own existing
// publish/replace mechanics (idempotent-by-slug route/posts-array
// replacement, the same GitHub Data API single-commit sequence) — a
// successful regenerate can never leave a duplicate route/posts-array
// entry/component behind, since it replaces via the exact same "same slug
// -> replace in place" logic every ordinary re-publish already uses.
//
// Safe replacement order (this feature's own explicit requirement): the
// entry's LIVE, already-published artifacts are never touched until the
// new content has passed SEO validation (publishEntry()'s own hard gate,
// unchanged) AND the publish/commit step itself succeeds — a
// generation/validation failure here throws, leaving the live page and its
// database row completely untouched; the caller (this route) never marks
// anything failed/deleted on a thrown error, it just surfaces a clear 502.
router.post('/regenerate', async (req, res) => {
  const { projectId, entryId, feedback } = req.body || {};
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });
  if (feedback !== undefined && feedback !== null && typeof feedback !== 'string') {
    return res.status(400).json({ error: 'feedback must be a string' });
  }

  if (!beginEntryPublish(entryId)) {
    return res.status(409).json({ error: 'This page already has a publish in progress — please wait for it to finish before trying again.' });
  }
  try {
    const { data: project, error: projectError } = await supabase
      .from('lpb_projects')
      .select('*')
      .eq('id', projectId)
      .eq('user_id', req.user.id)
      .single();
    if (projectError || !project) return res.status(404).json({ error: 'project not found' });

    const { data: entry, error: entryError } = await supabase
      .from('lpb_pseo_entries')
      .select('*')
      .eq('id', entryId)
      .eq('project_id', projectId)
      .eq('user_id', req.user.id)
      .single();
    if (entryError || !entry) return res.status(404).json({ error: 'entry not found' });

    clearStaleStop(project.id);
    try {
      console.log(`[pseo:regenerate] entryId=${entry.id} keyword="${entry.keyword}" hasFeedback=${Boolean(feedback && feedback.trim())}`);
      const result = await publishEntry({
        project,
        entry,
        regenerate: true,
        intelligentRegenerate: true,
        feedback,
        logTag: '[pseo:regenerate]',
      });
      res.json(result);
    } catch (err) {
      // Same convention as every other publish failure in this file
      // (POST /publish's own catch) — the entry's existing live artifacts and
      // database row are untouched by a thrown error; the caller only ever
      // sees a clear failure message, never a silently broken/deleted page.
      console.error('[pseo:regenerate] unhandled error — the previous page remains untouched:', err);
      if (err instanceof InsufficientCreditsError) return res.status(402).json({ error: err.message, code: err.code, needed: err.needed, available: err.available });
      res.status(502).json({ error: err.message });
    }
  } finally {
    endEntryPublish(entryId);
  }
});

// ============================================================================
// PSEO PAGE EDITOR (CLAUDE.md §14) — lets a user hand-edit an already-
// published page's saved content (meta/lead/sections/FAQ/CTA), optionally
// regenerating one piece at a time via AI, then re-publish via the existing
// POST /rerender above (free — re-renders + re-publishes saved content, no
// regeneration). None of the three endpoints below touch GitHub/deploy at
// all; only /rerender does that, same as every other "just editing saved
// content" path in this file (getContentForEntry's own reuse logic).
// ============================================================================

// GET /api/pseo/entry-content/:entryId — loads an entry's saved content for
// the editor. Scoped by entryId + user_id (no separate projectId in the URL,
// per this feature's own spec) — project ownership is then re-derived from
// entry.project_id and re-checked below, so this can never leak a project
// the caller doesn't own even indirectly through an entry id.
router.get('/entry-content/:entryId', async (req, res) => {
  const { entryId } = req.params;

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }
  if (!entry.generated_content) {
    return res.status(400).json({
      error: 'No saved content for this entry yet — publish it at least once (POST /publish) before editing.',
    });
  }

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', entry.project_id)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  // Read fresh (cheap — no Claude/SerpAPI) so the editor's link-insertion
  // suggestions always reflect the site's current real routes/blog section,
  // not a stale snapshot from whenever this page was first generated.
  // readSiteProfile() is designed to never throw (degrades to a partial
  // profile instead) — this try/catch is only a safety net for a genuinely
  // unexpected bug, same convention as every other caller of it.
  let siteProfile = null;
  try {
    siteProfile = await readSiteProfile(project);
  } catch (err) {
    console.error('[pseo:entry-content] readSiteProfile threw unexpectedly:', err);
  }

  console.log(`[pseo:entry-content] loaded — entryId=${entryId} projectId=${project.id}`);
  res.json({
    entryId: entry.id,
    projectId: entry.project_id,
    keyword: entry.keyword,
    pageType: entry.page_type,
    status: entry.status,
    liveUrl: entry.live_url,
    content: entry.generated_content,
    existingPages: siteProfile?.existingPages || [],
    blogListingRoute: siteProfile?.blogStructure?.listingRoute || null,
    lastEditedAt: entry.last_edited_at || null,
    publishedAt: entry.published_at || null,
  });
});

// Checks generated_content is well-formed enough to save and later render —
// returns a human-readable error string, or null if valid. Deliberately
// permissive on individual field values (any string is fine) but strict on
// the STRUCTURE renderPageTsx() actually depends on (sections/faq must be
// arrays of the right shape) — a malformed save here would otherwise only
// surface as a confusing crash much later, inside POST /rerender's call into
// renderPageTsx().
function validateContentShape(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return 'content must be an object';
  if (content.meta !== undefined && (typeof content.meta !== 'object' || content.meta === null)) {
    return 'meta must be an object';
  }
  if (content.meta?.primaryKeyword !== undefined && content.meta.primaryKeyword !== null && typeof content.meta.primaryKeyword !== 'string') {
    return 'meta.primaryKeyword must be a string';
  }
  if (content.meta?.secondaryKeywords !== undefined && (!Array.isArray(content.meta.secondaryKeywords) || content.meta.secondaryKeywords.some((k) => typeof k !== 'string'))) {
    return 'meta.secondaryKeywords must be a list of strings';
  }
  if (content.answerFirst !== undefined && content.answerFirst !== null && typeof content.answerFirst !== 'string') {
    return 'answerFirst must be a string';
  }
  if (!Array.isArray(content.sections)) return 'sections must be an array';
  for (let i = 0; i < content.sections.length; i++) {
    const s = content.sections[i];
    if (!s || typeof s !== 'object' || typeof s.heading !== 'string' || typeof s.bodyHtml !== 'string') {
      return `sections[${i}] must have a string "heading" and "bodyHtml"`;
    }
  }
  if (!Array.isArray(content.faq)) return 'faq must be an array';
  for (let i = 0; i < content.faq.length; i++) {
    const f = content.faq[i];
    if (!f || typeof f !== 'object' || typeof f.question !== 'string' || typeof f.answerHtml !== 'string') {
      return `faq[${i}] must have a string "question" and "answerHtml"`;
    }
  }
  if (content.cta !== undefined && content.cta !== null && typeof content.cta !== 'object') {
    return 'cta must be an object';
  }
  return null;
}

// SCRUM-147: edited SEO keywords, trimmed, blanks and repeats removed.
export function normalizeEditedKeywords(content) {
  const meta = content?.meta;
  if (!meta || (meta.primaryKeyword === undefined && meta.secondaryKeywords === undefined)) return content;
  const clean = (k) => String(k || '').trim().replace(/\s+/g, ' ');
  const primary = clean(meta.primaryKeyword);
  const seen = new Set(primary ? [primary.toLowerCase()] : []);
  const secondary = [];
  for (const k of Array.isArray(meta.secondaryKeywords) ? meta.secondaryKeywords : []) {
    const c = clean(k);
    if (c && !seen.has(c.toLowerCase())) {
      seen.add(c.toLowerCase());
      secondary.push(c);
    }
  }
  return { ...content, meta: { ...meta, primaryKeyword: primary || null, secondaryKeywords: secondary } };
}

export function syncBlueprintKeywords(blueprint, meta) {
  if (!blueprint || !meta) return blueprint;
  return {
    ...blueprint,
    ...(meta.primaryKeyword ? { primaryKeyword: meta.primaryKeyword } : {}),
    ...(Array.isArray(meta.secondaryKeywords) ? { secondaryKeywords: meta.secondaryKeywords } : {}),
  };
}

// PATCH /api/pseo/entry-content/:entryId — body { content }. Saves an edited
// generated_content object back onto the entry — a plain "save draft," never
// auto-publishes (that's a separate, explicit "Publish changes" action in
// the editor, calling POST /rerender). Same entryId+user_id scoping as GET
// above.
router.patch('/entry-content/:entryId', async (req, res) => {
  const { entryId } = req.params;
  const { content } = req.body;

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('id, page_blueprint')
    .eq('id', entryId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  const shapeError = validateContentShape(content);
  if (shapeError) {
    return res.status(400).json({ error: `Invalid content: ${shapeError}` });
  }

  const cleaned = normalizeEditedKeywords(content);
  const { data, error } = await supabase
    .from('lpb_pseo_entries')
    .update({
      generated_content: cleaned,
      // SCRUM-147: section rewrites read the keywords from the blueprint, so
      // keywords edited here are kept there too.
      ...(entry.page_blueprint ? { page_blueprint: syncBlueprintKeywords(entry.page_blueprint, cleaned.meta) } : {}),
      last_edited_at: new Date().toISOString(),
    })
    .eq('id', entryId)
    .select('generated_content')
    .single();
  if (error) {
    console.error('[pseo:entry-content] Supabase update failed:', error);
    return res.status(500).json({ error: error.message });
  }

  console.log(`[pseo:entry-content] saved draft — entryId=${entryId}`);
  res.json({ ok: true, content: data.generated_content });
});

// Parses the editor's flat sectionId scheme into { pieceType, index } —
// "answerFirst"/"cta" for the two singleton pieces, "section:<n>"/"faq:<n>"
// for an array item. Returns null for anything unrecognized so the route can
// 400 clearly rather than crashing on a bad index further down.
function parsePieceId(sectionId) {
  if (sectionId === 'answerFirst' || sectionId === 'cta') return { pieceType: sectionId, index: null };
  const sectionMatch = /^section:(\d+)$/.exec(sectionId || '');
  if (sectionMatch) return { pieceType: 'section', index: Number(sectionMatch[1]) };
  const faqMatch = /^faq:(\d+)$/.exec(sectionId || '');
  if (faqMatch) return { pieceType: 'faq', index: Number(faqMatch[1]) };
  return null;
}

// POST /api/pseo/regenerate-section — body { entryId, sectionId, instruction }.
// Regenerates ONE piece of an entry's already-written content — an existing
// section, the answer-first lead, the CTA, or a single FAQ answer — via
// contentWriter.js's regeneratePiece() (a single Claude call, reusing that
// file's own streaming/retry/fence-stripping machinery, per this feature's
// "reuse the content-writer's section-generation approach" spec). This is
// the ONLY paid operation anywhere in the page editor — every other editor
// action (typing directly, adding/removing an FAQ item, saving a draft,
// inserting a link) is free, plain-Supabase editing of already-saved
// content. Cheap even so: one section/lead/CTA/FAQ-answer per call, not a
// full-page regeneration. On success, the updated piece is merged into the
// entry's generated_content and saved immediately (not left for the
// frontend to separately PATCH) — this endpoint owns its own persistence, so
// an AI rewrite is never lost if the user navigates away before hitting
// "Save draft."
router.post('/regenerate-section', async (req, res) => {
  const { entryId, sectionId, instruction } = req.body;
  if (!entryId || !sectionId || !instruction) {
    return res.status(400).json({ error: 'entryId, sectionId, and instruction are required' });
  }

  const parsed = parsePieceId(sectionId);
  if (!parsed) {
    return res.status(400).json({
      error: `Invalid sectionId "${sectionId}" — expected "answerFirst", "cta", "section:<index>", or "faq:<index>"`,
    });
  }

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }
  if (!entry.generated_content) {
    return res.status(400).json({ error: 'No saved content for this entry yet.' });
  }

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', entry.project_id)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const content = entry.generated_content;
  let existing;
  if (parsed.pieceType === 'answerFirst') existing = { html: content.answerFirst };
  else if (parsed.pieceType === 'cta') existing = content.cta || {};
  else if (parsed.pieceType === 'section') existing = (content.sections || [])[parsed.index];
  else existing = (content.faq || [])[parsed.index];

  if ((parsed.pieceType === 'section' || parsed.pieceType === 'faq') && !existing) {
    return res.status(404).json({ error: `No ${parsed.pieceType} at index ${parsed.index}` });
  }

  console.log(
    `[pseo:regenerate-section] entryId=${entryId} pieceType=${parsed.pieceType}${parsed.index !== null ? ` index=${parsed.index}` : ''}`
  );

  try {
    const [companyData, siteProfile] = await Promise.all([loadCompanyData(project.id), readSiteProfile(project)]);
    // Credits: a flat section-rewrite charge, held before the AI call and
    // returned if the rewrite fails (server/billing/creditCharge.js).
    const result = await chargeSectionRewrite({
      project,
      entry,
      logTag: '[pseo:regenerate-section]',
      rewrite: () =>
        regeneratePiece({
          pieceType: parsed.pieceType,
          existing,
          instruction,
          blueprint: entry.page_blueprint,
          companyData,
          siteProfile,
          aiConfig: buildAiConfig(project),
          stats: content?.stats,
        }),
    });

    const updatedContent = { ...content };
    if (parsed.pieceType === 'answerFirst') {
      updatedContent.answerFirst = result.html;
    } else if (parsed.pieceType === 'cta') {
      updatedContent.cta = { ...(content.cta || {}), ...result };
    } else if (parsed.pieceType === 'section') {
      updatedContent.sections = [...content.sections];
      updatedContent.sections[parsed.index] = { ...updatedContent.sections[parsed.index], ...result };
      // The rewrite may have moved or dropped stat citations: rebuild the chart
      // specs from the stats still cited (no-op for pages without stats).
      Object.assign(updatedContent, refreshChartSpecs(updatedContent));
    } else {
      updatedContent.faq = [...content.faq];
      updatedContent.faq[parsed.index] = { ...updatedContent.faq[parsed.index], ...result };
    }

    const { error: updateError } = await supabase
      .from('lpb_pseo_entries')
      .update({ generated_content: updatedContent, last_edited_at: new Date().toISOString() })
      .eq('id', entryId);
    if (updateError) {
      // The regeneration itself succeeded — don't fail the request over a
      // bookkeeping write error, but do surface it so the frontend can warn
      // the user this change may not have actually persisted.
      console.error('[pseo:regenerate-section] Supabase save failed:', updateError);
      return res.json({ ...result, content: updatedContent, saveWarning: updateError.message });
    }

    console.log(`[pseo:regenerate-section] saved — entryId=${entryId} pieceType=${parsed.pieceType}`);
    res.json({ ...result, content: updatedContent });
  } catch (err) {
    // regeneratePiece() deliberately THROWS on failure (unlike
    // writePageContent()'s own pieces) so a failed rewrite never silently
    // overwrites the user's existing, already-published content.
    console.error('[pseo:regenerate-section] failed:', err);
    if (err instanceof InsufficientCreditsError) return res.status(402).json({ error: err.message, code: err.code, needed: err.needed, available: err.available });
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/redeploy — body { projectId }. Diagnostic-only endpoint to
// isolate the deploy-timing issue: redeploys the project's CURRENT main
// (whatever the deploy service's cloneOrPull() fetches at invocation time)
// with no content regeneration — no read-site, no competitor research, no
// Claude call, no GitHub write. Exactly the same deployViaVpsService() call
// publishPage() makes (step 7), reused directly rather than duplicated, then
// live-checks both the site root and the specific page path that was found
// 404ing, so a stale-checkout race can be isolated without re-spending Claude
// credits on a full publish. Not part of the page-generation pipeline proper
// — a standalone debugging tool for this one incident.
router.post('/redeploy', async (req, res) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  // Same ownership check as every other route above — an id belonging to
  // another user 404s exactly like a nonexistent one.
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id, github_repo, subdomain, app_dir')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }
  if (!project.github_repo) {
    return res.status(400).json({ error: 'project has no github_repo — has github_sync ever succeeded for it?' });
  }

  const slug = project.id;
  const subdomain = project.subdomain || `${slug}.${DOMAIN_SUFFIX}`;
  const appDir = project.app_dir || '';
  const rootUrl = `https://${subdomain}`;
  const newPageUrl = `https://${subdomain}${DIAGNOSTIC_NEW_PAGE_PATH}`;

  console.log(`[pseo:redeploy] starting — project=${slug} repo=${project.github_repo} appDir="${appDir}"`);

  try {
    const deployResult = await deployViaVpsService({ repoFullName: project.github_repo, slug, subdomain, appDir });
    console.log(
      `[pseo:redeploy] deploy call returned — ok=${deployResult.ok} liveUrl=${deployResult.liveUrl || 'n/a'} detail=${deployResult.detail || 'none'}`
    );

    let rootLive = false;
    let newPageLive = false;
    if (deployResult.ok) {
      console.log(`[pseo:redeploy] checking root — ${rootUrl}`);
      ({ reachable: rootLive } = await checkLive(rootUrl));
      console.log(`[pseo:redeploy] root live=${rootLive}`);

      console.log(`[pseo:redeploy] checking new page — ${newPageUrl}`);
      ({ reachable: newPageLive } = await checkLive(newPageUrl));
      console.log(`[pseo:redeploy] new page live=${newPageLive}`);
    }

    const result = {
      deployOk: deployResult.ok,
      rootLive,
      newPageLive,
      details: {
        repo: project.github_repo,
        slug,
        subdomain,
        appDir,
        rootUrl,
        newPageUrl,
        deployDetail: deployResult.detail || null,
        deployLiveUrl: deployResult.liveUrl || null,
      },
    };
    console.log(`[pseo:redeploy] done — deployOk=${result.deployOk} rootLive=${rootLive} newPageLive=${newPageLive}`);
    res.json(result);
  } catch (err) {
    // deployViaVpsService()/checkLive() are both designed to never throw
    // (they normalize failures into { ok: false }/false returns instead) —
    // this is only a safety net for a genuinely unexpected bug, same
    // convention as every other route's catch-all above.
    console.error('[pseo:redeploy] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// Normalizes a header cell for flexible column matching: trims, lowercases,
// strips everything but letters/digits — so "Page Type", "page_type",
// "PageType", and "page-type" all collapse to the same "pagetype" key.
function normalizeHeader(cell) {
  return String(cell ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Reads the header row and returns the column index to use for each field of
// interest, or -1 if that column wasn't present. keywordIdx falls back to
// column 0 (the first column) if no column is literally named
// keyword/keywords — matching the task's stated flexible-detection rule.
function detectUploadColumns(headerRow) {
  const normalized = headerRow.map(normalizeHeader);
  const find = (names) => normalized.findIndex((h) => names.includes(h));
  const keywordIdx = find(['keyword', 'keywords']);
  return {
    keywordIdx: keywordIdx !== -1 ? keywordIdx : 0,
    topicIdx: find(['topic']),
    pageTypeIdx: find(['pagetype']),
    industryIdx: find(['industry']),
    cityIdx: find(['city']),
  };
}

// Turns parsed CSV rows (array-of-arrays, first row = headers) into
// candidate entries. Never throws — a row that can't be read is skipped and
// noted in `warnings`, same "one bad row doesn't fail the whole upload"
// convention as generate.js's per-file extraction (§2/§6). Blank-keyword rows
// are skipped silently (not a warning-worthy problem — trailing blank lines
// are normal in a spreadsheet export).
function extractCandidateEntries(rows, warnings) {
  if (!rows.length) return { candidates: [], blankRowCount: 0 };
  const { keywordIdx, topicIdx, pageTypeIdx, industryIdx, cityIdx } = detectUploadColumns(rows[0]);

  const candidates = [];
  let blankRowCount = 0;
  for (let i = 1; i < rows.length; i++) {
    const rowNum = i + 1; // 1-indexed, matching what a spreadsheet app would show
    try {
      const row = rows[i] || [];
      const keyword = String(row[keywordIdx] ?? '').trim();
      if (!keyword) {
        blankRowCount++;
        continue;
      }
      const topic = topicIdx !== -1 ? String(row[topicIdx] ?? '').trim() : '';
      const pageType = pageTypeIdx !== -1 ? String(row[pageTypeIdx] ?? '').trim() : '';
      // industry/city have no dedicated lpb_pseo_entries columns — folded
      // into `topic` (the closest existing free-text descriptive field)
      // rather than inventing new schema for two optional columns.
      const industry = industryIdx !== -1 ? String(row[industryIdx] ?? '').trim() : '';
      const city = cityIdx !== -1 ? String(row[cityIdx] ?? '').trim() : '';
      const extra = [industry, city].filter(Boolean).join(', ');
      const finalTopic = [topic, extra].filter(Boolean).join(' — ') || null;

      candidates.push({ keyword, topic: finalTopic, page_type: pageType || null });
    } catch (err) {
      warnings.push(`Row ${rowNum}: ${err.message}`);
    }
  }
  return { candidates, blankRowCount };
}

// Attaches uploaded keywords to the project's latest plan (highest
// month_index), creating a fresh draft plan if none exists yet. Deliberately
// NOT the full POST /plans logic (generatePlan(), existingKeywords, Claude) —
// this upload path spends zero Claude calls, so it only needs the plan-row
// shell to attach entries to, not AI-generated ones.
async function getOrCreateLatestPlan(projectId, userId) {
  const { data: latestPlan, error } = await supabase
    .from('lpb_pseo_plans')
    .select('*')
    .eq('project_id', projectId)
    .order('month_index', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Supabase select from lpb_pseo_plans failed: ${error.message}`);
  if (latestPlan) return latestPlan;

  const { data: newPlan, error: insertError } = await supabase
    .from('lpb_pseo_plans')
    .insert({ project_id: projectId, user_id: userId, month_index: 1, status: 'draft' })
    .select()
    .single();
  if (insertError) throw new Error(`Supabase insert into lpb_pseo_plans failed: ${insertError.message}`);
  return newPlan;
}

// POST /api/pseo/entries/upload — multipart body { projectId, file }, file
// is a .csv (Excel/.xlsx/.xls support was deliberately left out of this pass
// — the npm `xlsx` package is pinned to a version with two unpatched
// high-severity CVEs (prototype pollution, ReDoS) that SheetJS only fixed in
// versions distributed via their own CDN rather than the npm registry;
// parsing untrusted uploaded files with it wasn't worth that risk. Revisit
// with the CDN-tarball install if Excel support becomes a real need).
// Bulk-adds keywords to a plan WITHOUT spending any Claude calls — no
// generatePlan(), no page-generation pipeline, just parsing + row inserts,
// so this is cheap and safe to test repeatedly. Never throws on a bad row
// (see extractCandidateEntries above); dedupes against every keyword already
// in this project's plans (case-insensitive, trimmed) plus duplicates within
// the same upload.
router.post('/entries/upload', upload.single('file'), async (req, res) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });
  if (!req.file) return res.status(400).json({ error: 'file is required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  console.log(
    `[pseo:upload] request received — projectId=${projectId} userId=${req.user.id} filename=${req.file.originalname}`
  );

  const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
  if (ext !== 'csv') {
    return res.status(400).json({
      error: `Unsupported file type ".${ext}" — only .csv is supported right now (see CLAUDE.md §14 for why .xlsx/.xls were deferred).`,
    });
  }

  const parseResult = Papa.parse(req.file.buffer.toString('utf-8').trim(), { skipEmptyLines: true });
  const rows = parseResult.data;
  if (!rows.length) {
    return res.json({ added: 0, skipped: 0, duplicates: 0, warnings: ['File is empty'] });
  }

  const warnings = [];
  const { candidates, blankRowCount } = extractCandidateEntries(rows, warnings);
  console.log(
    `[pseo:upload] parsed ${candidates.length} candidate keyword(s) from ${rows.length - 1} data row(s), ${blankRowCount} blank`
  );

  const { data: existingEntries, error: existingError } = await supabase
    .from('lpb_pseo_entries')
    .select('keyword')
    .eq('project_id', projectId);
  if (existingError) {
    console.error('[pseo:upload] Supabase select from lpb_pseo_entries failed:', existingError);
    return res.status(500).json({ error: existingError.message });
  }
  const existingKeywords = new Set((existingEntries || []).map((e) => (e.keyword || '').trim().toLowerCase()));
  // Two keywords with the same page address would overwrite each other's page.
  const existingSlugs = new Set((existingEntries || []).filter((e) => e.keyword).map((e) => slugifyForFile(e.keyword)));

  const toInsert = [];
  const seenInBatch = new Set();
  const seenSlugs = new Set();
  let duplicates = 0;
  for (const candidate of candidates) {
    const normalized = candidate.keyword.trim().toLowerCase();
    const slug = slugifyForFile(candidate.keyword);
    if (existingKeywords.has(normalized) || seenInBatch.has(normalized) || existingSlugs.has(slug) || seenSlugs.has(slug)) {
      duplicates++;
      continue;
    }
    seenInBatch.add(normalized);
    seenSlugs.add(slug);
    toInsert.push(candidate);
  }

  if (!toInsert.length) {
    console.log(`[pseo:upload] nothing new to insert — candidates=${candidates.length} duplicates=${duplicates}`);
    return res.json({ added: 0, skipped: blankRowCount, duplicates, warnings });
  }

  let plan;
  try {
    plan = await getOrCreateLatestPlan(projectId, req.user.id);
  } catch (err) {
    console.error('[pseo:upload] failed to get/create plan:', err);
    return res.status(500).json({ error: err.message });
  }
  console.log(`[pseo:upload] attaching to plan — planId=${plan.id} monthIndex=${plan.month_index}`);

  const { data: inserted, error: insertError } = await supabase
    .from('lpb_pseo_entries')
    .insert(
      toInsert.map((c) => ({
        plan_id: plan.id,
        project_id: projectId,
        user_id: req.user.id,
        keyword: c.keyword,
        exact_keyword: c.keyword, // uploaded by the user: used exactly as written
        topic: c.topic,
        page_type: c.page_type,
        status: 'pending',
      }))
    )
    .select();
  if (insertError) {
    console.error('[pseo:upload] Supabase insert into lpb_pseo_entries failed:', insertError);
    return res.status(500).json({ error: insertError.message });
  }

  console.log(
    `[pseo:upload] complete — added=${inserted.length} skipped=${blankRowCount} duplicates=${duplicates} warnings=${warnings.length}`
  );
  res.json({ added: inserted.length, skipped: blankRowCount, duplicates, warnings, planId: plan.id });
});

// ============================================================================
// TEMPORARY DEMO SCAFFOLDING — remove after demo.
//
// The Replit Agent build path (githubSync.js's `agent` export provider) has
// proven unreliable for building a real Insights hub page, so this bypasses
// it entirely: the hub page is generated deterministically (no Claude call,
// same philosophy as renderPage.js's step 6) and committed straight to
// GitHub via the same Git Data API sequence publishPage.js already uses for
// real PSEO publishes (step 7) — reused via the exports above
// (fetchFileText/insertPageImport/insertOrReplaceRoute/commitFilesToRepo),
// not duplicated. This whole block — the helper function, the route, and
// nothing else in this file — should be deleted once the demo is done; it
// has no place in the real page-generation pipeline (CLAUDE.md §14) and was
// never part of its planned 7 steps.
// ============================================================================

const jsExprDemo = (value) => JSON.stringify(value ?? '');

// Deterministically builds the Insights hub .tsx: a responsive grid of cards,
// one per already-published PSEO page (keyword as title, linking to its
// route), or a simple "coming soon" message if none are published yet. Same
// scoped-style-block-with-detected-theme-tokens approach as renderPage.js
// (colors via findToken()/var(--...) with a safe fallback, never inventing a
// token the site doesn't have) so the hub visually matches real PSEO pages.
function buildInsightsHubTsx({ siteProfile, publishedEntries, companyName, appDir }) {
  const componentName = 'Insights';
  const filePath = appDir ? `${appDir}/src/pages/Insights.tsx` : 'src/pages/Insights.tsx';

  const usesLayout = Boolean(siteProfile?.layoutComponentPath);
  const layoutImport = usesLayout
    ? `import Layout from '${relativeImportPath(filePath, siteProfile.layoutComponentPath)}';`
    : null;

  const props = siteProfile?.themeTokens?.customProperties || {};
  const foregroundName = findToken(props, ['foreground', 'text', 'color-text']);
  const backgroundName = findToken(props, ['background', 'bg', 'color-background']);
  const primaryName = findToken(props, ['primary', 'accent', 'color-primary']);
  const mutedName = findToken(props, ['muted-foreground', 'secondary-foreground', 'color-muted', 'muted']);
  const cardBgName = findToken(props, ['card', 'color-card', 'muted']);
  const borderName = findToken(props, ['border', 'color-border']);

  const foregroundVar = foregroundName ? `var(--${foregroundName}, inherit)` : 'inherit';
  const backgroundVar = backgroundName ? `var(--${backgroundName}, inherit)` : 'inherit';
  const primaryVar = primaryName ? `var(--${primaryName}, var(--color-primary, #2563eb))` : 'var(--color-primary, #2563eb)';
  const mutedVar = mutedName ? `var(--${mutedName}, inherit)` : 'inherit';
  const cardBgVar = cardBgName ? `var(--${cardBgName}, rgba(255,255,255,0.04))` : 'rgba(255,255,255,0.04)';
  const borderVar = borderName ? `var(--${borderName}, rgba(255,255,255,0.12))` : 'rgba(255,255,255,0.12)';

  const styleBlock = `.insights-hub {
  max-width: 72rem;
  margin: 0 auto;
  padding: 3rem 1.5rem;
  color: ${foregroundVar};
  background-color: ${backgroundVar};
}
.insights-hub h1 {
  font-size: 2.25rem;
  font-weight: 700;
  margin-bottom: 0.5rem;
}
.insights-hub .insights-subhead {
  color: ${mutedVar};
  margin-bottom: 2.5rem;
}
.insights-hub .insights-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 1.5rem;
}
.insights-hub .insights-card {
  display: block;
  padding: 1.5rem;
  border-radius: 0.75rem;
  border: 1px solid ${borderVar};
  background-color: ${cardBgVar};
  color: ${foregroundVar};
  text-decoration: none;
  transition: border-color 0.15s ease;
}
.insights-hub .insights-card:hover {
  border-color: ${primaryVar};
}
.insights-hub .insights-card h2 {
  font-size: 1.125rem;
  font-weight: 600;
  margin: 0;
  color: ${primaryVar};
}
.insights-hub .insights-empty {
  color: ${mutedVar};
}`;

  const cardsTsx = publishedEntries
    .map(
      (e) => `          <a href={${jsExprDemo(e.page_path)}} className="insights-card">
            <h2>{${jsExprDemo(e.keyword)}}</h2>
          </a>`
    )
    .join('\n');

  const bodyContentTsx = publishedEntries.length
    ? `        <div className="insights-grid">\n${cardsTsx}\n        </div>`
    : `        <p className="insights-empty">{${jsExprDemo('More insights coming soon.')}}</p>`;

  const subhead = `Practical guidance and industry insights${companyName ? ` from ${companyName}` : ''}.`;
  const metaDescription = `Insights and resources${companyName ? ` from ${companyName}` : ''}.`;

  const innerTsx = `      <div className="insights-hub">
        <h1>{${jsExprDemo('Insights')}}</h1>
        <p className="insights-subhead">{${jsExprDemo(subhead)}}</p>
${bodyContentTsx}
      </div>`;

  const bodyTsx = usesLayout ? `      <Layout>\n${innerTsx}\n      </Layout>` : innerTsx;

  const tsxSource = `import { Helmet } from 'react-helmet-async';
${layoutImport ? `${layoutImport}\n` : ''}
// TEMPORARY DEMO SCAFFOLDING — remove after demo. Deterministically built by
// POST /api/pseo/build-insights-hub (server/pseo/pseoRoutes.js), bypassing
// the unreliable Replit Agent build entirely — same GitHub-API-injection
// approach as the real PSEO publish pipeline (CLAUDE.md §14, step 7), just
// for one hand-authored hub page instead of a content-writer-produced one.
export default function ${componentName}() {
  return (
    <>
      <Helmet>
        <title>{${jsExprDemo('Insights')}}</title>
        <meta name="description" content={${jsExprDemo(metaDescription)}} />
        <style dangerouslySetInnerHTML={{ __html: ${jsExprDemo(styleBlock)} }} />
      </Helmet>
${bodyTsx}
    </>
  );
}
`;

  return { tsxSource, filePath, componentName };
}

// POST /api/pseo/build-insights-hub — body { projectId }. TEMPORARY DEMO
// SCAFFOLDING (see the block comment above) — builds a real Insights hub
// page ourselves (deterministic, no Claude, no Replit Agent) and injects it
// straight into the repo via the same GitHub Git Data API path
// publishPage() uses, since the Agent build for this page has proven
// unreliable. Reuses fetchFileText/insertPageImport/insertOrReplaceRoute/
// commitFilesToRepo from publishPage.js and runExclusiveForProject from
// githubSync.js rather than re-implementing any of the git-mutating logic.
router.post('/build-insights-hub', async (req, res) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  console.log(`[pseo:insights-hub] request received — projectId=${projectId} userId=${req.user?.id}`);

  // Same ownership check as every other route above.
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }
  if (!project.github_repo) {
    return res.status(400).json({ error: 'project has no github_repo — has github_sync ever succeeded for it?' });
  }

  try {
    console.log(`[pseo:insights-hub] reading site profile — project=${project.id}`);
    const siteProfile = await readSiteProfile(project);
    if (!siteProfile?.routingFile) {
      return res.status(400).json({ error: 'could not determine routingFile from siteProfile — cannot locate App.tsx' });
    }

    const { data: publishedEntries, error: entriesError } = await supabase
      .from('lpb_pseo_entries')
      .select('keyword, page_path, live_url')
      .eq('project_id', projectId)
      .eq('user_id', req.user.id)
      .eq('status', 'published');
    if (entriesError) {
      console.error('[pseo:insights-hub] Supabase select from lpb_pseo_entries failed:', entriesError);
      return res.status(500).json({ error: entriesError.message });
    }
    const entries = publishedEntries || [];
    console.log(`[pseo:insights-hub] found ${entries.length} published PSEO page(s)`);

    const appDir = siteProfile.appDir ?? project.app_dir ?? '';
    const { tsxSource, filePath, componentName } = buildInsightsHubTsx({
      siteProfile,
      publishedEntries: entries,
      companyName: project.company_name,
      appDir,
    });
    console.log(`[pseo:insights-hub] generated ${componentName} — filePath=${filePath}`);

    const slashIdx = project.github_repo.indexOf('/');
    const org = project.github_repo.slice(0, slashIdx);
    const repoName = project.github_repo.slice(slashIdx + 1);
    const routingFilePath = siteProfile.routingFile;
    const branch = 'main';

    console.log(`[pseo:insights-hub] fetching current routing file — ${routingFilePath}`);
    const currentAppTsx = await fetchFileText(org, repoName, branch, routingFilePath);

    console.log(`[pseo:insights-hub] inserting import + replacing /insights route`);
    let updatedAppTsx;
    try {
      updatedAppTsx = insertPageImport(currentAppTsx, componentName);
      updatedAppTsx = insertOrReplaceRoute(updatedAppTsx, { routePath: '/insights', componentName });
    } catch (err) {
      throw new Error(`[insert route] ${err.message}`);
    }

    // Same per-project_id serialization as publishPage.js's own git-mutating
    // section — this writes to the same repo/routing file a concurrent PSEO
    // publish could also be touching.
    console.log(`[pseo:insights-hub] committing ${filePath} + ${routingFilePath}`);
    const commitSha = await runExclusiveForProject(project.id, () =>
      commitFilesToRepo(
        org,
        repoName,
        branch,
        [
          { path: filePath, content: tsxSource },
          { path: routingFilePath, content: updatedAppTsx },
        ],
        'pseo: build Insights hub page (temporary demo scaffolding)'
      )
    );
    console.log(`[pseo:insights-hub] commit pushed — sha=${commitSha}`);

    const slug = project.id;
    const subdomain = project.subdomain || `${slug}.b2botix.ai`;
    const deployAppDir = project.app_dir || '';

    console.log(`[pseo:insights-hub] triggering deploy — repo=${project.github_repo} slug=${slug}`);
    const deployResult = await deployViaVpsService({ repoFullName: project.github_repo, slug, subdomain, appDir: deployAppDir });
    if (!deployResult.ok) {
      console.error(`[pseo:insights-hub] deploy failed — ${deployResult.detail}`);
      return res.status(502).json({ error: `[deploy] ${deployResult.detail || 'deploy failed'}`, commitSha });
    }
    console.log(`[pseo:insights-hub] deploy reported success`);

    const liveUrl = `https://${subdomain}/insights`;
    console.log(`[pseo:insights-hub] live-checking — ${liveUrl}`);
    const { reachable } = await checkLive(liveUrl);
    if (!reachable) {
      console.error(`[pseo:insights-hub] live-check failed — ${liveUrl}`);
      return res.status(502).json({
        error: `[live-check] deployed but ${liveUrl} did not respond OK after retries`,
        commitSha,
      });
    }
    console.log(`[pseo:insights-hub] confirmed live — ${liveUrl}`);

    res.json({ ok: true, liveUrl, commitSha, publishedPageCount: entries.length });
  } catch (err) {
    console.error('[pseo:insights-hub] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});
// ============================================================================
// END TEMPORARY DEMO SCAFFOLDING
// ============================================================================

// PATCH /api/pseo/entries/bulk — body { ids: [...], status }. Bulk approve
// (or any other single-status bulk transition) in one round trip instead of
// looping the single-entry PATCH below client-side. Registered before
// PATCH /entries/:id so Express doesn't match "bulk" as an :id value.
router.patch('/entries/bulk', async (req, res) => {
  const { ids, status } = req.body;
  if (!Array.isArray(ids) || !ids.length) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }
  if (!ENTRY_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${ENTRY_STATUSES.join(', ')}` });
  }

  // .eq('user_id', ...) is what actually enforces ownership here — ids the
  // caller doesn't own are silently excluded from the update rather than
  // erroring, same "matching rows only" semantics as every other user-scoped
  // update in this codebase.
  const { data, error } = await supabase
    .from('lpb_pseo_entries')
    .update({ status })
    .in('id', ids)
    .eq('user_id', req.user.id)
    .select();
  if (error) {
    console.error('Supabase bulk update to lpb_pseo_entries failed:', error);
    return res.status(500).json({ error: error.message });
  }

  res.json({ entries: data });
});

// PATCH /api/pseo/entries/:id — updates one entry's editable fields. Only
// keys in ENTRY_EDITABLE_FIELDS that are actually present in the body are
// applied — everything else on the row (plan_id, project_id, timestamps,
// the not-yet-used scheduling/publish columns) is left untouched.
router.patch('/entries/:id', async (req, res) => {
  const { id } = req.params;

  if (Object.prototype.hasOwnProperty.call(req.body, 'status') && !ENTRY_STATUSES.includes(req.body.status)) {
    return res.status(400).json({ error: `status must be one of: ${ENTRY_STATUSES.join(', ')}` });
  }
  // word_count_target (word-count-selector feature) — `null` is explicitly
  // allowed (clears back to the default behavior); anything else must pass
  // the same validation the initial setup flow applies (positive integers,
  // min < max, max <= ABSOLUTE_MAX_WORDS). Backend validation is mandatory
  // here regardless of what the UI already checked — a stored, unvalidated
  // value would otherwise silently corrupt the prompt text/budget math
  // several pipeline stages downstream.
  if (Object.prototype.hasOwnProperty.call(req.body, 'word_count_target') && req.body.word_count_target !== null) {
    const wctResult = validateWordCountTarget(req.body.word_count_target);
    if (!wctResult.valid) return res.status(400).json({ error: `word_count_target: ${wctResult.error}` });
  }

  const updates = {};
  for (const field of ENTRY_EDITABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(req.body, field)) {
      updates[field] = req.body[field];
    }
  }
  if (!Object.keys(updates).length) {
    return res.status(400).json({ error: 'No editable fields provided' });
  }
  // A keyword the user edits by hand is used exactly as written (exactKeyword.js).
  if (typeof updates.keyword === 'string') {
    updates.keyword = updates.keyword.trim();
    if (!updates.keyword) return res.status(400).json({ error: 'keyword cannot be empty' });
    updates.exact_keyword = updates.keyword;
  }

  // Scoped to the caller's own entry — an id belonging to another user 404s
  // exactly like a nonexistent one, same convention used everywhere else in
  // this codebase (generate.js's project lookup, POST /plans above).
  const { data, error } = await supabase
    .from('lpb_pseo_entries')
    .update(updates)
    .eq('id', id)
    .eq('user_id', req.user.id)
    .select()
    .single();
  if (error || !data) {
    return res.status(404).json({ error: 'entry not found' });
  }

  res.json(data);
});

// ============================================================================
// EXTERNAL PUBLISHING TARGETS + SEQUENTIAL AUTO-RUN (CLAUDE.md §16)
//
// Lets a PSEO project be connected to an external publishing destination
// (V1: a GitHub repository the user owns) and then run the whole
// "analyze -> generate page 1 -> optional preview -> publish page 1 ->
// generate page 2 -> ..." workflow automatically, with no per-page
// Generate/Publish/Live click required. Credentials are collected up front
// (before Analyze), verified read-only (no commit), encrypted at rest
// (server/lib/credentialsCrypto.js), and never returned to the client.
// ============================================================================

// Pure — validates the `method` value POST /analyze-and-run received against
// the full SUPPORTED_METHODS list (github/vercel/vps/wordpress), returning a
// human-readable error string or null. Extracted specifically so this one
// regression (this route used to hardcode a github-only SAFE_TARGET_METHODS
// list here, making it impossible to create a new PSEO Agent project with
// WordPress/Vercel/VPS as the sole publishing method) is directly
// unit-testable without any Supabase/HTTP I/O — same "extract the one piece
// of logic with real edge-case behavior" convention as
// deriveExternalProjectName() above (pseoRoutes.test.js).
export function validatePublishMethod(method) {
  if (!method || !SUPPORTED_METHODS.includes(method)) {
    return `A publishing method is required — one of: ${SUPPORTED_METHODS.join(', ')}`;
  }
  return null;
}

// POST /api/pseo/publish-targets — body { projectId, method, config, token }.
// Connects (or replaces) an EXISTING project's publishing/deployment
// target for ANY supported method (github/vercel/vps/wordpress — CLAUDE.md's
// "Final Stage: Deployment Integration") — the counterpart to
// POST /analyze-and-run below, which only ever connects 'github' as part of
// CREATING a brand-new external project. This route is for a project that
// already exists (the normal LPB pipeline, or a prior analyze-and-run) and
// wants to connect (or reconnect) a deployment target — e.g. adding a
// Vercel/VPS/WordPress connection once hosting has been identified.
// Reuses saveAndVerifyPublishTarget() exactly as-is — that function was
// already written method-agnostic (CLAUDE.md §16); only the route layer
// needed a non-GitHub-specific entry point for an existing project. Same
// "verify first, only persist a working connection" behavior as every other
// save path in this file — see saveAndVerifyPublishTarget()'s own comment.
// Finds which public URL serves a GitHub connection's pages and saves it on
// the connection (urlProbe.js), then re-checks its red pages with it. Runs in
// the background (a probe page may need a site deploy).
function startUrlCheck(target, project) {
  if (target?.method !== 'github' || !project?.source_url) return false;
  runUrlCheck({ target, project });
  return true;
}

router.post('/publish-targets/:id/check-url', async (req, res) => {
  const { data: target } = await supabase.from('lpb_pseo_publish_targets').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
  if (!target) return res.status(404).json({ error: 'connection not found' });
  const { data: project } = await supabase.from('lpb_projects').select('id, source_url').eq('id', target.project_id).eq('user_id', req.user.id).maybeSingle();
  if (!startUrlCheck(target, project)) return res.status(400).json({ error: 'Only GitHub connections of a website project have a page URL to check.' });
  res.status(202).json({ checking: true });
});

router.post('/publish-targets', async (req, res) => {
  const { projectId, method, config, token } = req.body || {};
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });
  if (!method || !SUPPORTED_METHODS.includes(method)) {
    return res.status(400).json({ error: `method must be one of: ${SUPPORTED_METHODS.join(', ')}` });
  }

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id, source_url')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .maybeSingle();
  if (projectError || !project) return res.status(404).json({ error: 'project not found' });

  const result = await saveAndVerifyPublishTarget({ projectId, userId: req.user.id, method, config: config || {}, token });
  if (!result.ok) return res.status(400).json({ error: result.error });
  startUrlCheck(result.target, project); // GitHub: find the public URL in the background
  res.json(serializePublishTarget(result.target));
});

// POST /api/pseo/publish-targets/verify — body { method, config, token }.
// Read-only check ONLY — confirms the target is reachable and the
// credentials are accepted, WITHOUT saving anything or making any commit
// (CLAUDE.md §16 item 3). Used by the "Analyze" flow below before it ever
// creates a project or persists a credential; also reachable standalone as
// the connection UI's "test connection" affordance for ANY supported method
// (github/vercel/vps/wordpress) — validated against the same SUPPORTED_METHODS
// list POST /analyze-and-run now validates its own `method` against (via
// validatePublishMethod() above) — a real, previously-confirmed bug: this
// route used to reject vercel/vps/wordpress verification even though
// saveAndVerifyPublishTarget() already supported them internally, and
// POST /analyze-and-run separately hardcoded a github-only list of its own
// (SAFE_TARGET_METHODS, since removed) that made the same methods
// unreachable from the one-and-only project-creation flow.
router.post('/publish-targets/verify', async (req, res) => {
  const { method, config, token } = req.body || {};
  if (!method || !SUPPORTED_METHODS.includes(method)) {
    return res.status(400).json({ error: `method must be one of: ${SUPPORTED_METHODS.join(', ')}` });
  }
  const result = await verifyTargetCredentials({ method, config: config || {}, token });
  if (!result.ok) return res.status(400).json({ connected: false, error: result.error });
  res.json({ connected: true, method, repository: result.fullName, private: result.private, projectName: result.projectName, host: result.host });
});

// GET /api/pseo/publish-targets/:projectId — safe, non-secret connection
// status for EVERY publishing target connected to a project (an array — a
// project can now hold both a 'github' source connection and a separate
// vercel/vps/wordpress deployment connection at once, CLAUDE.md's Final
// Stage: Deployment Integration multi-connection support). Empty array if
// none exist yet. NEVER includes the credential —
// serializePublishTarget() (publishTargets.js) is the one place that
// guarantee is enforced.
router.get('/publish-targets/:projectId', async (req, res) => {
  const { projectId } = req.params;
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) return res.status(404).json({ error: 'project not found' });

  const targets = await getPublishTargetsForProject(projectId, req.user.id);
  res.json(targets.map(serializePublishTarget));
});

// DELETE /api/pseo/publish-targets/:id — disconnects a project's publishing
// target. User-scoped — an id belonging to another user 404s like a
// nonexistent one, same convention as every other delete in this codebase.
router.delete('/publish-targets/:id', async (req, res) => {
  const { id } = req.params;
  const result = await deletePublishTarget(id, req.user.id);
  if (!result.ok) return res.status(500).json({ error: result.error });
  res.json({ ok: true });
});

// GET /api/pseo/auto-run-status/:projectId — what the frontend polls to
// drive the sequential-progress UI (the PSEO Agent surface's
// pages/pseo-agent/PseoAgentRun.jsx). Returns the project's
// newest plan (if any) with its entries — including the fine-grained
// generation_status/generation_error columns the manual PlanPage UI doesn't
// use — plus whether a run is CURRENTLY active in this server process.
router.get('/auto-run-status/:projectId', async (req, res) => {
  const { projectId } = req.params;

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) return res.status(404).json({ error: 'project not found' });

  const { data: latestPlan } = await supabase
    .from('lpb_pseo_plans')
    .select('*')
    .eq('project_id', projectId)
    .order('month_index', { ascending: false })
    .limit(1)
    .maybeSingle();

  let entries = [];
  if (latestPlan) {
    const { data: entryRows, error: entriesError } = await supabase
      .from('lpb_pseo_entries')
      .select('*')
      .eq('plan_id', latestPlan.id)
      // Same soft-delete exclusion as GET /plans/:projectId above — a
      // permanently-deleted entry must never keep showing as an active row
      // on the PSEO Agent Run page.
      .neq('generation_status', 'deleted')
      .order('created_at', { ascending: true });
    if (entriesError) {
      console.error('[pseo:auto-run-status] Supabase select from lpb_pseo_entries failed:', entriesError);
      return res.status(500).json({ error: entriesError.message });
    }
    entries = entryRows || [];
  }

  // analyze-and-run (the flow this status page belongs to) only ever
  // connects a 'github' source target here — PseoAgentRun.jsx reads
  // publishTarget.config.owner/repo specifically, so this stays the single
  // github-method row rather than the full array GET /publish-targets/
  // :projectId now returns.
  const targets = await getPublishTargetsForProject(projectId, req.user.id);
  const githubTarget = targets.find((t) => t.method === 'github') || null;

  res.json({
    project: { id: project.id, companyName: project.company_name, sourceUrl: project.source_url },
    publishTarget: serializePublishTarget(githubTarget),
    plan: latestPlan || null,
    entries,
    running: isAutoRunActive(projectId),
    // { entryId: position } for pages waiting in the publish queue (1 = next).
    publishQueue: publishQueuePositions(projectId),
  });
});

// GET /api/pseo/preview/:entryId — the OPTIONAL preview action (CLAUDE.md
// §16 item 9). Renders the entry's already-generated content as a
// self-contained HTML document (staticPageRenderer.js — framework-agnostic,
// same renderer the GitHub external-target publisher commits) and returns
// it as { html } for the frontend to show in a sandboxed iframe via
// srcDoc. Deliberately: does NOT generate anything if content isn't ready
// yet (400, not a trigger), does NOT publish anything, does NOT change any
// status, and is entirely safe to call repeatedly or never at all — the
// sequential workflow in autoRunner.js never waits on this being called.
router.get('/preview/:entryId', async (req, res) => {
  const { entryId } = req.params;

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) return res.status(404).json({ error: 'entry not found' });
  if (!entry.generated_content) {
    return res.status(400).json({ error: 'This page has not been generated yet — nothing to preview.' });
  }

  const { data: project } = await supabase.from('lpb_projects').select('company_name').eq('id', entry.project_id).single();

  const { html } = renderStaticHtmlPage({ content: entry.generated_content, entry, companyName: project?.company_name });
  res.json({ html });
});

// Step 4 of POST /analyze-and-run (planning only), exported for tests.
// Returns the planned keywords and the typed-keyword analysis: null unless
// typed keywords seeded AI suggestions. Both are sent back by the route.
export async function planSetupKeywords({ project, keywordInput, aiSuggest, pageCount, deps = {} }) {
  const { analyzeUserInputImpl = analyzeUserInput, generatePlanImpl = generatePlan, readSiteProfileImpl = readSiteProfile, analyzeContentGapsImpl = analyzeContentGaps } = deps;
  const aiConfig = buildAiConfig(project);
  let inputAnalysis = null;
  const aiPlan = async (typedKeywords, count) => {
    const rawInput = typedKeywords ? typedKeywords.join(', ') : null;
    if (rawInput) {
      console.log(`[pseo:analyze-and-run] analyzing typed keywords as a seed for AI suggestions — projectId=${project.id} input="${rawInput}"`);
      inputAnalysis = await analyzeUserInputImpl(rawInput, aiConfig);
      return generatePlanImpl(
        { company_name: project.company_name, live_url: project.live_url, company_data: null, scraped_text: null },
        1,
        typedKeywords, // existing: the AI suggests different pages
        null,
        count,
        { rawInput, analyzed: inputAnalysis },
        aiConfig
      );
    }
    console.log(`[pseo:analyze-and-run] planning from automatic site+gap-analysis discovery — projectId=${project.id}`);
    let siteProfile = null;
    let gapAnalysis = null;
    try {
      siteProfile = await readSiteProfileImpl(project);
      gapAnalysis = await analyzeContentGapsImpl({ project, siteProfile, existingEntries: [] });
    } catch (err) {
      console.error(`[pseo:analyze-and-run] site read / gap analysis failed unexpectedly — continuing without it:`, err);
    }
    return generatePlanImpl(
      { company_name: project.company_name, live_url: project.live_url, company_data: null, scraped_text: siteProfile?.externalContentText || null },
      1,
      [],
      gapAnalysis,
      count,
      null,
      aiConfig
    );
  };
  const planned = await planBatchKeywords({ text: keywordInput, aiSuggest: Boolean(aiSuggest), existing: [], aiPlan, aiCount: pageCount });
  return { planned, inputAnalysis };
}

// POST /api/pseo/analyze-and-run — body { websiteUrl, companyName?, method,
// config, token, pagesToGenerate?, deploymentMethod?, deploymentConfig?,
// deploymentToken?, pageUrlTemplate?, keywordInput? }. THE single "Analyze"
// action (PSEO Agent) — verifies credentials, creates the project, and plans
// an initial batch of CANDIDATE keywords. `method` is the PRIMARY publishing
// destination and may be ANY of SUPPORTED_METHODS (github/vercel/vps/
// wordpress) — GitHub is not required merely to create a project; each
// method's own required fields are validated by its own adapter's verify
// function via verifyTargetCredentials() below (server/pseo/publishTargets.js
// / server/pseo/publishers/*.js), never by a github-shaped check hardcoded
// here.
//
// `keywordInput` (optional, free text — e.g. "lead generation for
// manufacturing in Pune") is the PSEO Agent's optional user-provided
// keyword/topic field. When given, it's classified by the Input Analyzer
// (inputAnalyzer.js) and planning is driven directly from it
// (plannerAgent.js's user-input-driven prompts) instead of the automatic
// site+gap-analysis flow. Both paths converge at the same outcome: a set of
// candidate `lpb_pseo_entries` rows, inserted PENDING/IDLE.
//
// IMPORTANT — this does NOT start generation or publishing anymore. Doing
// so unconditionally used to skip straight to autoRunner.js's startAutoRun()
// (fire-and-forget); a MANDATORY keyword-review gate now sits between
// planning and generation — see POST /finalize-keywords below, the only
// thing that actually starts the sequential generate+publish run, and only
// for whichever candidate keywords the user explicitly keeps after
// reviewing/editing/adding/removing them. This route now does everything
// EXCEPT that: it plans and returns candidates for review, synchronously
// (same "Claude-heavy call, caller shows its own waiting state" pattern
// already used by POST /plans above), in order:
//   1. Verify `method`'s credentials READ-ONLY (no commit, no project
//      created yet if this fails) — so a bad token/config never leaves any
//      partial state behind.
//   2. Create the external project (same intake+snapshot logic as the
//      existing POST /external-projects above — not duplicated, this calls
//      the same helpers).
//   3. Save the now-verified target, encrypted, against that project — as
//      the SOURCE (method='github') or as a DEPLOYMENT-only target
//      (vercel/vps/wordpress), exactly as publishTargets.js's own
//      SOURCE_METHODS/DEPLOYMENT_METHODS split already expects.
//   3b. Optionally save+verify a SEPARATE DEPLOYMENT target (vercel/vps/
//      wordpress) — ONLY supported when the primary `method` is 'github'
//      (the older "GitHub source + additional hosting" combined-setup path);
//      for any other primary method there is nothing to layer this on top
//      of, since that method already publishes directly on its own. Reuses
//      saveAndVerifyPublishTarget() exactly as-is. A failure here is a
//      WARNING, not a hard error — the project + its primary target are
//      already correctly set up at this point, so a bad deployment
//      credential never blocks the run — it's just reported and can be
//      fixed later from Manage Connections.
//   4. Plan the candidate keywords (Input Analyzer + user-input-driven
//      planning, or the existing automatic site+gap-analysis flow) and
//      insert them as PENDING/IDLE `lpb_pseo_entries` — nothing generates
//      or publishes yet. Returns them for review.
router.post('/analyze-and-run', async (req, res) => {
  const {
    websiteUrl,
    companyName,
    method,
    config,
    token,
    pagesToGenerate,
    deploymentMethod,
    deploymentConfig,
    deploymentToken,
    pageUrlTemplate,
    keywordInput,
    aiSuggest,
    aiProvider,
    aiModel,
    resourcePageUrl,
    wordCountTarget,
    contentPreferences,
  } = req.body || {};
  if (!websiteUrl) return res.status(400).json({ error: 'websiteUrl is required' });
  // Typed keywords are always saved exactly as written (typedKeywords.js);
  // checked before anything is created, whether or not "Also let AI suggest
  // more keywords" is ticked.
  const typedCheck = parseTypedKeywords(keywordInput).length ? typedKeywordEntries(keywordInput, []) : null;
  if (typedCheck?.error) {
    console.log(`[pseo:analyze-and-run] keywords — typed=${parseTypedKeywords(keywordInput).length} aiSuggest=${Boolean(aiSuggest)} path=error error="${typedCheck.error}"`);
    return res.status(400).json({ error: typedCheck.error, stage: 'keywords' });
  }
  const methodError = validatePublishMethod(method);
  if (methodError) return res.status(400).json({ error: methodError });

  // Word-count-selector feature — validated up front, before any writes,
  // same "a bad value should never leave partial state behind" convention
  // as the aiConfig validation right below. Omitted entirely (undefined) is
  // valid and means every entry this run creates keeps the original default
  // behavior; an explicitly-provided but malformed value is rejected
  // outright rather than silently clamped/ignored.
  const contentPreferencesResult = validateContentPreferences(contentPreferences ?? null);
  if (!contentPreferencesResult.valid) {
    return res.status(400).json({ error: `contentPreferences: ${contentPreferencesResult.error}`, stage: 'content-preferences' });
  }

  let validatedWordCountTarget = null;
  if (wordCountTarget != null) {
    const wctResult = validateWordCountTarget(wordCountTarget);
    if (!wctResult.valid) return res.status(400).json({ error: `wordCountTarget: ${wctResult.error}`, stage: 'word-count-target' });
    validatedWordCountTarget = wctResult.value;
  }

  // Validated up front, before any writes — a bad aiProvider/aiModel should
  // never leave a partially-created project behind. New project generation
  // from the UI always sends an explicit selection (PseoAgentSetup.jsx); an
  // older/back-compat caller that omits it entirely still works (see
  // resolveProjectAiConfig() above) and gets the server's own env-based
  // default, unchanged from before this feature existed.
  const aiConfigResult = resolveProjectAiConfig({ aiProvider, aiModel });
  if (!aiConfigResult.ok) return res.status(400).json({ error: aiConfigResult.error, stage: 'ai-config' });

  // Real max enforced here regardless of what the frontend sends (the
  // deployed /setup page already offers a 1–20 dropdown matching this exact
  // clamp, CLAUDE.md's PSEO Agent spec) — an invalid/missing value falls
  // back to the existing safe default of 5, never silently to 0 or NaN.
  const pageCount = Math.min(20, Math.max(1, Number(pagesToGenerate) || 5));

  // --- Step 1: verify credentials FIRST — no project/DB writes yet at all. ---
  console.log(`[pseo:analyze-and-run] verifying publish target — method=${method}`);
  const verification = await verifyTargetCredentials({ method, config: config || {}, token });
  if (!verification.ok) {
    return res.status(400).json({ error: verification.error, stage: 'verify-credentials' });
  }

  // --- Step 2: create the external project (reuses the same intake +
  // snapshot logic as POST /external-projects above). ---
  const intakeResult = await intakeWebsiteUrl({ websiteUrl });
  if (intakeResult.status !== 'success') {
    return res.status(400).json({ error: 'Invalid websiteUrl', details: intakeResult.errors, stage: 'intake' });
  }
  const { normalizedUrl } = intakeResult.data;

  // Refuse an address that doesn't lead to a real site (e.g. a domain with
  // ".agency" left off) before any project row is written: otherwise every
  // live check on this project fails with "fetch failed".
  const reachable = await checkWebsiteReachable(normalizedUrl);
  if (!reachable.ok) {
    console.warn(`[pseo:analyze-and-run] website check failed — url=${normalizedUrl} reason=${reachable.reason}`);
    return res.status(400).json({ error: reachable.error, stage: 'intake' });
  }

  const snapshot = await readWebsiteSnapshot({ websiteUrl: normalizedUrl });
  const snapshotWarnings = [...(snapshot.warnings || []), ...(snapshot.errors || [])];

  // --- Resource-Based CTA feature, Phase 1 (setup-time collection only —
  // see resourceExtraction.js's own header comment for full scope). Entirely
  // optional and additive: when `resourcePageUrl` isn't provided, this whole
  // block is skipped and resourcePageUrlNormalized/resourceMap stay at their
  // "nothing provided" defaults below — the rest of this route (project
  // creation, target verification, keyword planning) is completely
  // unaffected either way, byte-for-byte the same as before this feature
  // existed. Crawled ONCE here, at setup time, via the SAME
  // readWebsiteSnapshot() the main site snapshot above just used — no second
  // crawler. Wrapped so a bad/unreachable resource URL can never fail
  // project creation: every failure degrades to an empty resource_map, only
  // ever logged (never exposing anything credential-shaped — this is a
  // public page fetch, same as the main site snapshot). ---
  let resourcePageUrlNormalized = null;
  let resourceMap = [];
  const trimmedResourcePageUrl = resourcePageUrl && String(resourcePageUrl).trim();
  if (trimmedResourcePageUrl) {
    const resourceIntake = await intakeWebsiteUrl({ websiteUrl: trimmedResourcePageUrl });
    if (resourceIntake.status !== 'success') {
      console.warn(`[pseo:analyze-and-run] resourcePageUrl is not a valid URL — skipping resource extraction: "${trimmedResourcePageUrl}"`);
      // Kept as given (best-effort) rather than dropped — nothing crawled,
      // but the user's intent isn't silently lost from the stored project.
      resourcePageUrlNormalized = trimmedResourcePageUrl;
    } else {
      resourcePageUrlNormalized = resourceIntake.data.normalizedUrl;
      try {
        console.log(`[pseo:analyze-and-run] crawling resource page — url=${resourcePageUrlNormalized}`);
        const resourceSnapshot = await readWebsiteSnapshot({ websiteUrl: resourcePageUrlNormalized });
        if (resourceSnapshot.status !== 'success') {
          console.warn(
            `[pseo:analyze-and-run] resource page crawl did not succeed — resource_map will be empty: ${(resourceSnapshot.errors || []).join('; ') || 'unknown reason'}`
          );
        }
        const extraction = await extractResourcesFromSnapshot({
          snapshot: resourceSnapshot,
          sourceUrl: resourcePageUrlNormalized,
          aiConfig: { provider: aiConfigResult.ai_provider, model: aiConfigResult.ai_model },
        });
        resourceMap = extraction.resources;
        if (extraction.meta?.errors?.length) {
          console.warn(`[pseo:analyze-and-run] resource extraction reported errors (resource_map may be partial/empty): ${extraction.meta.errors.join('; ')}`);
        }
        console.log(`[pseo:analyze-and-run] resource extraction complete — resourceCount=${resourceMap.length}`);
      } catch (err) {
        // Second safety net on top of readWebsiteSnapshot()/
        // extractResourcesFromSnapshot()'s own "never throws" design — a bug
        // in this new, optional stage must never break project creation.
        console.error(`[pseo:analyze-and-run] resource extraction failed unexpectedly — continuing with an empty resource_map: ${err.message}`);
      }
    }
  }

  const derivedName = deriveExternalProjectName({
    companyName,
    snapshotTitle: snapshot.data?.title,
    hostname: intakeResult.data.hostname,
  });
  if (!derivedName) {
    return res.status(400).json({ error: 'Could not determine a project name for this URL — pass companyName explicitly', stage: 'name' });
  }

  console.log(`[pseo:analyze-and-run] creating project — url=${normalizedUrl} name="${derivedName}" userId=${req.user.id}`);
  let id;
  try {
    id = await makeProjectId(derivedName);
  } catch (err) {
    console.error('[pseo:analyze-and-run] makeProjectId failed:', err);
    return res.status(500).json({ error: err.message, stage: 'project-id' });
  }

  const { data: project, error: projectInsertError } = await supabase
    .from('lpb_projects')
    .insert({
      id,
      company_name: derivedName,
      source_url: normalizedUrl,
      user_id: req.user.id,
      ai_provider: aiConfigResult.ai_provider,
      ai_model: aiConfigResult.ai_model,
      resource_page_url: resourcePageUrlNormalized,
      resource_map: resourceMap,
    })
    .select()
    .single();
  if (projectInsertError) {
    console.error('[pseo:analyze-and-run] Supabase insert into lpb_projects failed:', projectInsertError);
    return res.status(500).json({ error: projectInsertError.message, stage: 'create-project' });
  }
  console.log(`[pseo:analyze-and-run] project created — projectId=${project.id}`);

  // Content preferences (page images) — saved separately so a database
  // without the content_preferences column yet still creates the project.
  const preferenceWarnings = [];
  if (contentPreferencesResult.value) {
    const saved = await saveContentPreferences(project.id, req.user.id, contentPreferencesResult.value);
    if (saved.ok) {
      project.content_preferences = contentPreferencesResult.value;
      console.log(`[pseo:analyze-and-run] image configuration saved — ${JSON.stringify(contentPreferencesResult.value)}`);
    } else {
      preferenceWarnings.push('Image settings were not saved (database update pending) — pages will be generated without images.');
    }
  }

  // --- Step 3: save the already-verified target against this project. This
  // re-verifies (cheap, read-only) rather than trusting the check above
  // blindly across the time it took to create the project — negligible cost
  // for the safety of never persisting a credential that wasn't actually
  // confirmed against the row it's about to be attached to. ---
  const saveResult = await saveAndVerifyPublishTarget({ projectId: project.id, userId: req.user.id, method, config: config || {}, token });
  if (saveResult.ok) startUrlCheck(saveResult.target, project); // GitHub: find the public URL in the background
  if (!saveResult.ok) {
    console.error(`[pseo:analyze-and-run] publish target save failed after project creation — projectId=${project.id}:`, saveResult.error);
    return res.status(400).json({
      error: saveResult.error,
      stage: 'save-target',
      project, // the project WAS created — surfaced so the caller isn't left with an orphaned id and no way to see it
    });
  }

  // --- Step 3b: optionally connect a SEPARATE deployment target (vercel/vps/
  // wordpress). ONLY supported when the primary `method` is 'github' — the
  // older "GitHub source + additional hosting" combined-setup path. For any
  // other primary method, `deploymentMethod` doesn't apply (that method
  // already publishes directly on its own) and is reported as a warning
  // rather than silently acted on or hard-rejected. A failure to connect it
  // is likewise a WARNING, not a hard error — the project + its primary
  // target are already correctly set up at this point, and github-only
  // publishing (the existing smart-routing page injection into the site's
  // own detected blog structure) is already a fully valid path on its own,
  // so a bad deployment credential never blocks the run; it's just reported
  // and can be fixed later from Manage Connections. `pageUrlTemplate`
  // (top-level, optional — the configured URL structure, e.g.
  // "https://mysite.com/insights/{slug}") is folded into deploymentConfig so
  // every deployment adapter's existing config.pageUrlTemplate support (see
  // vercelAdapter.js/vpsAdapter.js) picks it up with no adapter changes.
  let deploymentTargetResult = null;
  const deployWarnings = [];
  if (deploymentMethod && method !== 'github') {
    deployWarnings.push(
      `The separate "deploymentMethod" option is only supported when the primary publishing method is GitHub — ignored (primary method "${method}" already publishes directly).`
    );
  } else if (deploymentMethod) {
    if (!DEPLOYMENT_METHODS.includes(deploymentMethod)) {
      deployWarnings.push(
        `Unsupported hosting/deployment method "${deploymentMethod}" — skipped. GitHub-only publishing will be used for now.`
      );
    } else {
      const mergedDeploymentConfig = {
        ...(deploymentConfig || {}),
        ...(pageUrlTemplate && !deploymentConfig?.pageUrlTemplate ? { pageUrlTemplate } : {}),
      };
      console.log(`[pseo:analyze-and-run] verifying+saving deployment target — projectId=${project.id} method=${deploymentMethod}`);
      const deploySaveResult = await saveAndVerifyPublishTarget({
        projectId: project.id,
        userId: req.user.id,
        method: deploymentMethod,
        config: mergedDeploymentConfig,
        token: deploymentToken,
      });
      if (!deploySaveResult.ok) {
        console.warn(`[pseo:analyze-and-run] deployment target connection failed (non-fatal) — projectId=${project.id}: ${deploySaveResult.error}`);
        deployWarnings.push(`Hosting/deployment connection failed: ${deploySaveResult.error}. You can retry from Manage Connections.`);
      } else {
        deploymentTargetResult = deploySaveResult.target;
      }
    }
  }

  // --- Step 4: plan candidate keywords — SYNCHRONOUS, no generation/
  // publishing started here. Typed keywords are always saved exactly as
  // written; with "Also let AI suggest more keywords" ticked the AI adds
  // keywords on top; an empty box is AI discovery (typedKeywords.js). ---
  let planEntries;
  let planned;
  let inputAnalysis = null;
  try {
    ({ planned, inputAnalysis } = await planSetupKeywords({ project, keywordInput, aiSuggest, pageCount }));
    planEntries = planned.entries || [];
    console.log(
      `[pseo:analyze-and-run] keywords — projectId=${project.id} path=${planned.path || 'error'} typed=${planned.typedCount} aiSuggest=${Boolean(aiSuggest)} ` +
        `aiAdded=${planned.aiAdded ?? 0} removed=${planned.removed?.length ?? 0}${planned.aiError ? ` aiError="${planned.aiError}"` : ''}`
    );
  } catch (err) {
    console.error(`[pseo:analyze-and-run] keyword planning failed — projectId=${project.id}:`, err);
    return res.status(502).json({
      error: `Keyword planning failed: ${err.message}`,
      stage: 'plan-keywords',
      project,
      publishTarget: serializePublishTarget(saveResult.target),
      deploymentTarget: serializePublishTarget(deploymentTargetResult),
      warnings: [...snapshotWarnings, ...deployWarnings, ...preferenceWarnings],
    });
  }

  if (!planEntries.length) {
    return res.status(502).json({
      error: 'Planning produced zero keyword opportunities — try a different input, or a broader website.',
      stage: 'plan-keywords',
      project,
      publishTarget: serializePublishTarget(saveResult.target),
      deploymentTarget: serializePublishTarget(deploymentTargetResult),
      warnings: [...snapshotWarnings, ...deployWarnings, ...preferenceWarnings],
    });
  }

  const { data: plan, error: planError } = await supabase
    .from('lpb_pseo_plans')
    .insert({ project_id: project.id, user_id: req.user.id, month_index: 1, status: 'draft' })
    .select()
    .single();
  if (planError) {
    console.error(`[pseo:analyze-and-run] failed to insert plan — projectId=${project.id}:`, planError);
    return res.status(500).json({ error: planError.message, stage: 'save-plan', project });
  }

  // Candidates are inserted PENDING/IDLE — the mandatory keyword-review
  // gate. Nothing generates or publishes until POST /finalize-keywords is
  // explicitly called with the user's finalized selection.
  const { data: insertedEntries, error: entriesError } = await supabase
    .from('lpb_pseo_entries')
    .insert(
      planEntries.map((entry) => ({
        plan_id: plan.id,
        project_id: project.id,
        user_id: req.user.id,
        keyword: entry.keyword,
        exact_keyword: entry.exact_keyword || null,
        topic: entry.topic,
        page_type: entry.page_type,
        seo_notes: entry.seo_notes,
        geo_notes: entry.geo_notes,
        aeo_notes: entry.aeo_notes,
        status: 'pending',
        generation_status: 'idle',
        word_count_target: validatedWordCountTarget,
      }))
    )
    .select();
  if (entriesError) {
    console.error(`[pseo:analyze-and-run] failed to insert entries — projectId=${project.id}:`, entriesError);
    return res.status(500).json({ error: entriesError.message, stage: 'save-entries', project, plan });
  }
  console.log(`[pseo:analyze-and-run] planned ${insertedEntries.length} candidate keyword(s) — projectId=${project.id}, awaiting review`);

  // Capture the site's header & footer in the background (siteShell.js), so
  // it is ready (and shown on Content Preferences) before the first page.
  const primaryIsDeployment = DEPLOYMENT_METHODS.includes(method);
  const shellTargets = { deploymentTarget: deploymentTargetResult || (primaryIsDeployment ? saveResult.target : null), sourceTarget: primaryIsDeployment ? null : saveResult.target };
  if (projectUsesShell(shellTargets)) {
    ensureSiteShell(project);
  }

  res.json({
    project,
    publishTarget: serializePublishTarget(saveResult.target),
    deploymentTarget: serializePublishTarget(deploymentTargetResult),
    pagesToGenerate: pageCount,
    wordCountTarget: validatedWordCountTarget,
    plan,
    entries: withFlags(insertedEntries, planEntries),
    keywordPath: planned.path,
    inputAnalysis,
    warnings: [...snapshotWarnings, ...deployWarnings, ...preferenceWarnings],
  });
});

// POST /api/pseo/entries — body { projectId, planId, keyword, topic?,
// page_type? }. Adds ONE manually-typed candidate keyword during the
// mandatory keyword-review stage (the review UI's "+ Add Keyword") — no
// Claude call, a plain insert, same "free, instant UI action" convention as
// POST /entries/upload's CSV path. Inserted PENDING/IDLE, exactly like a
// planner-generated candidate, so it's indistinguishable to
// POST /finalize-keywords below.
router.post('/entries', async (req, res) => {
  const { projectId, planId, keyword, topic, page_type: pageType } = req.body || {};
  if (!projectId || !planId) return res.status(400).json({ error: 'projectId and planId are required' });
  if (!keyword || !String(keyword).trim()) return res.status(400).json({ error: 'keyword is required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) return res.status(404).json({ error: 'project not found' });

  const { data: plan, error: planLookupError } = await supabase
    .from('lpb_pseo_plans')
    .select('id')
    .eq('id', planId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (planLookupError || !plan) return res.status(404).json({ error: 'plan not found' });

  const { data: inserted, error: insertError } = await supabase
    .from('lpb_pseo_entries')
    .insert({
      plan_id: planId,
      project_id: projectId,
      user_id: req.user.id,
      keyword: keyword.trim(),
      exact_keyword: keyword.trim(), // typed by the user: used exactly as written
      topic: topic ? String(topic).trim() : null,
      page_type: pageType ? String(pageType).trim() : null,
      status: 'pending',
      generation_status: 'idle',
    })
    .select()
    .single();
  if (insertError) {
    console.error('[pseo:entries] Supabase insert failed:', insertError);
    return res.status(500).json({ error: insertError.message });
  }

  console.log(`[pseo:entries] added manual candidate — entryId=${inserted.id} projectId=${projectId} keyword="${inserted.keyword}"`);
  res.json(inserted);
});

// DELETE /api/pseo/entries/:id — removes a candidate keyword during the
// mandatory keyword-review stage (the review UI's "Remove"). Only allowed
// while the entry hasn't started generating/publishing yet
// (generation_status='idle') — refuses to delete anything already in
// progress or finished, so this can never be used to make an active/
// completed page vanish from its own history.
router.delete('/entries/:id', async (req, res) => {
  const { id } = req.params;

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('id, generation_status')
    .eq('id', id)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) return res.status(404).json({ error: 'entry not found' });
  if (entry.generation_status !== 'idle') {
    return res.status(400).json({ error: `Cannot remove an entry that has already started (generation_status="${entry.generation_status}")` });
  }

  const { error: deleteError } = await supabase.from('lpb_pseo_entries').delete().eq('id', id).eq('user_id', req.user.id);
  if (deleteError) {
    console.error('[pseo:entries] Supabase delete failed:', deleteError);
    return res.status(500).json({ error: deleteError.message });
  }

  console.log(`[pseo:entries] removed candidate — entryId=${id}`);
  res.json({ ok: true });
});

// DELETE /api/pseo/entries/:id/permanent — Feature 1: permanently removes a
// PSEO page from every system PSEO Agent actually controls. Distinct from
// the idle-only DELETE /entries/:id above (which only ever removes a
// candidate that never started generating/publishing) — this route is for
// a page that HAS been generated/published/gone live, a deliberately
// separate endpoint rather than widening the idle-only one, so that
// route's own existing safety guarantee (never touches anything already in
// progress or finished) is never weakened by this one.
//
// SAFETY ORDER (this feature's own explicit requirement): external
// artifacts are removed FIRST (deletePseoEntry(), publishEntry.js — the
// connected GitHub source and/or deployment target, whichever apply), each
// removal independently attempted and, where a real public URL was ever
// recorded, its removal independently verified. ONLY THEN is the database
// record marked deleted. If external cleanup throws unexpectedly, this
// returns a 502 and the database row is left completely untouched — the
// entry stays exactly as it was, safely retryable, never silently
// soft-deleted over a failed cleanup.
//
// Idempotent: calling this again on an already-deleted entry is a safe
// no-op (checked explicitly below) — and even without that check,
// deletePseoEntry()'s own removal primitives already treat "nothing left
// to remove" as a normal, successful outcome throughout, never an error.
//
// Soft delete, not a hard row delete — this feature's own stated
// preference where the architecture supports it: the row is KEPT
// (generated_content/page_blueprint/history preserved for audit/
// debugging, matching this codebase's own existing convention of never
// silently losing a generation's history) but marked
// generation_status='deleted' — the exact same prose-only status-string
// convention this table already uses for every other state (idle/queued/
// generating/.../stopped/failed), so no schema migration is needed for
// this value itself. Every user-facing listing that would otherwise keep
// showing it now excludes it explicitly: GET /plans/:projectId and GET
// /auto-run-status/:projectId both filter `generation_status != 'deleted'`
// (see their own comments); GET /published-pages/:projectId already
// excludes it for free via its existing generation_status allow-list
// (`in ['live','committed']`, which 'deleted' was never part of).
//
// Locking: each actual external mutation this reaches (a GitHub commit via
// commitFilesToRepo()'s own runExclusiveForProject() call, an SFTP
// upload/delete via the VPS adapter's own per-target lock) is individually
// serialized against a concurrent publish/regenerate/delete touching the
// SAME repo/target — the same granularity publishEntry()/publishPage()
// themselves already use (neither wraps its own multi-step flow in one
// single outer lock either); this route does not add a second, coarser
// lock around the whole request, which would risk a same-key re-entrant
// deadlock against those same internal locks for no real safety gain.
router.delete('/entries/:id/permanent', async (req, res) => {
  const { id } = req.params;

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', id)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) return res.status(404).json({ error: 'entry not found' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', entry.project_id)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) return res.status(404).json({ error: 'project not found' });

  if (entry.generation_status === 'deleted') {
    return res.json({ ok: true, alreadyDeleted: true, entry });
  }

  let cleanup;
  try {
    cleanup = await deletePseoEntry({ project, entry, logTag: '[pseo:delete]' });
  } catch (err) {
    console.error(`[pseo:delete] external cleanup failed unexpectedly — entryId=${id} — database record left untouched:`, err);
    return res.status(502).json({ error: err.message, stage: 'external-cleanup' });
  }

  // Only NOW, after external cleanup has actually run (successfully
  // removed something, or confirmed there was nothing left to remove), is
  // the database record marked deleted — never before, per this feature's
  // own explicit safety-order requirement.
  const { data: updated, error: updateError } = await supabase
    .from('lpb_pseo_entries')
    .update({ generation_status: 'deleted', generation_error: null })
    .eq('id', id)
    .eq('user_id', req.user.id)
    .select()
    .single();
  if (updateError) {
    // The external cleanup genuinely succeeded (or found nothing to clean
    // up) at this point — a DB write failure here is a bookkeeping
    // problem, not a cleanup failure, so this is a 500 with the cleanup
    // result attached (worth surfacing — a retry is safe and idempotent),
    // not a 502 implying the cleanup itself failed.
    console.error(`[pseo:delete] external cleanup succeeded but marking the database record deleted failed — entryId=${id}:`, updateError);
    return res.status(500).json({ error: updateError.message, stage: 'mark-deleted', cleanup });
  }

  console.log(
    `[pseo:delete] permanently deleted — entryId=${id} github=${JSON.stringify(cleanup.github)} deployment=${JSON.stringify(cleanup.deployment)} verification=${JSON.stringify(cleanup.verification)}`
  );
  res.json({ ok: true, entry: updated, cleanup });
});

// POST /api/pseo/finalize-keywords — body { projectId, planId, entryIds }.
// THE mandatory keyword-review gate's finish line — the ONLY thing that
// actually starts page generation/publishing for a PSEO Agent run.
// `entryIds` is the user's final, explicit selection (after whatever
// combination of edit/add/remove/select they made in the review UI) — the
// single source of truth for what gets generated. Deliberately does NOT
// leave an in-between state where an un-finalized "not selected" candidate
// could ever be picked up by a later run/resume: every candidate belonging
// to this plan that ISN'T in entryIds is deleted outright (covers both an
// explicit "Remove" and a plain "leave it unchecked" the same way), and
// every candidate that IS gets marked approved/queued.
//
// Deliberately reuses autoRunner.js's startResumeRun() rather than a new
// runner — a freshly-queued entry list is exactly what that function
// already knows how to run sequentially with stop-on-failure (CLAUDE.md's
// PSEO Agent spec), so this needed zero new orchestration code. Same
// fire-and-forget + activeRuns-guard + "return immediately, poll
// GET /auto-run-status/:projectId" shape as every other run-starting route.
router.post('/finalize-keywords', async (req, res) => {
  const { projectId, planId, entryIds } = req.body || {};
  if (!projectId || !planId) return res.status(400).json({ error: 'projectId and planId are required' });
  if (!Array.isArray(entryIds) || !entryIds.length) {
    return res.status(400).json({ error: 'entryIds must be a non-empty array — at least one keyword must be finalized' });
  }

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) return res.status(404).json({ error: 'project not found' });

  const { data: allEntries, error: entriesError } = await supabase
    .from('lpb_pseo_entries')
    .select('id, generation_status')
    .eq('plan_id', planId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id);
  if (entriesError) {
    console.error('[pseo:finalize-keywords] Supabase select failed:', entriesError);
    return res.status(500).json({ error: entriesError.message });
  }
  if (!allEntries.length) return res.status(404).json({ error: 'plan not found or has no entries' });

  const finalizedSet = new Set(entryIds);
  const toKeep = allEntries.filter((e) => finalizedSet.has(e.id));
  const toDiscard = allEntries.filter((e) => !finalizedSet.has(e.id));
  if (!toKeep.length) return res.status(400).json({ error: 'None of the given entryIds belong to this plan' });

  // Credits: can the balance cover every finalized page? Shadow mode only
  // logs; enforce mode refuses before anything is changed. Each page is
  // still held/charged individually as it is generated.
  const creditCheck = await checkBatchCredits({ project, pages: toKeep.length });
  if (creditCheck.needed != null) {
    console.log(`[pseo:finalize-keywords] credits — ${toKeep.length} page(s) × ${creditCheck.perPage} = ${creditCheck.needed}, available ${creditCheck.available}${creditCheck.internal ? ' (internal account)' : ''}${creditCheck.fits ? '' : ` — ${creditCheck.mode === 'enforce' ? 'refused' : 'shadow: would be refused'}`}`);
  }
  if (!creditCheck.ok) {
    return res.status(402).json({ error: `Not enough credits: ${toKeep.length} page(s) need ${creditCheck.needed} credits and ${creditCheck.available} are available.`, code: 'insufficient_credits', needed: creditCheck.needed, available: creditCheck.available });
  }

  // Refuses to discard anything already past the review stage (a genuinely
  // impossible state at this point in the flow — finalize is only ever
  // called once per plan, before any generation has started — but checked
  // explicitly rather than trusted, same "don't silently do something
  // destructive to real work" caution as every other delete in this file).
  const alreadyStarted = toDiscard.filter((e) => e.generation_status !== 'idle');
  if (alreadyStarted.length) {
    return res.status(400).json({
      error: `${alreadyStarted.length} entry(ies) being discarded have already started generating/publishing — refusing to remove them. Only unstarted (idle) candidates can be discarded at finalize time.`,
    });
  }

  if (toDiscard.length) {
    const { error: deleteError } = await supabase
      .from('lpb_pseo_entries')
      .delete()
      .in('id', toDiscard.map((e) => e.id));
    if (deleteError) {
      console.error('[pseo:finalize-keywords] Supabase delete of discarded entries failed:', deleteError);
      return res.status(500).json({ error: deleteError.message });
    }
  }

  const { error: updateError } = await supabase
    .from('lpb_pseo_entries')
    .update({ status: 'approved', generation_status: 'queued' })
    .in('id', toKeep.map((e) => e.id));
  if (updateError) {
    console.error('[pseo:finalize-keywords] Supabase update of finalized entries failed:', updateError);
    return res.status(500).json({ error: updateError.message });
  }

  console.log(
    `[pseo:finalize-keywords] finalized — projectId=${projectId} kept=${toKeep.length} discarded=${toDiscard.length}`
  );

  const result = startResumeRun({ project });
  if (!result.started) {
    return res.status(409).json({ error: 'A run is already in progress for this project', started: false });
  }

  res.json({ started: true, kept: toKeep.length, discarded: toDiscard.length });
});

// POST /api/pseo/resume-run — body { projectId }. Continues a sequential
// auto-run that was INTERRUPTED (most commonly a whole server restart
// mid-run — a single page's own failure already stops a run cleanly on its
// own via autoRunner.js's processEntriesSequentially(), so this is never
// needed just because one page failed; the user retries that one page
// instead, e.g. via POST /publish, and the run stays stopped there until
// Resume is explicitly clicked). Already implemented by the deployed
// frontend (src/api.js's resumeAutoRunPseo(), src/pages/PseoAgentRun.jsx's
// "Resume run" button) — this is the backend counterpart that was missing.
// Same user/project ownership check as every other route in this file;
// `isAutoRunActive()`/`startResumeRun()` reuse the exact same in-memory
// activeRuns guard startAutoRun() already uses, so a resume can never run
// concurrently with an already-active run for the same project. Fire-and-
// forget, same "return immediately, poll GET /auto-run-status/:projectId for
// progress" shape as POST /analyze-and-run — never a second runner
// implementation, autoRunner.js's runResumeAutoRun() reuses the exact same
// processEntriesSequentially() engine a fresh run uses.
router.post('/resume-run', async (req, res) => {
  const { projectId } = req.body || {};
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) return res.status(404).json({ error: 'project not found' });

  if (isAutoRunActive(projectId)) {
    return res.status(409).json({ error: 'A run is already in progress for this project', started: false });
  }

  const result = startResumeRun({ project });
  if (!result.started) {
    return res.status(409).json({ error: 'A run is already in progress for this project', started: false });
  }

  console.log(`[pseo:resume-run] started — projectId=${projectId} userId=${req.user.id}`);
  res.json({ started: true });
});

// POST /api/pseo/stop-run — body { projectId }. Requests a cooperative stop
// of whatever's currently running for this project — a tracked sequential
// auto-run (autoRunner.js) OR a single ad-hoc POST /publish / POST /rerender
// call, both of which check the same project-scoped flag
// (runCancellation.js). Deliberately NO isAutoRunActive() gate, unlike
// /resume-run above — stopping should always be accepted, including to
// interrupt a lone publish click that was never part of a tracked "run" at
// all. Returns immediately; the in-flight work honors the request at its
// next cooperative checkpoint (between generation's per-section/FAQ calls,
// between entries, or between live-check retry attempts) — poll
// GET /auto-run-status/:projectId (or re-check the entry) to see the actual
// 'stopped' status land. Same user/project ownership check as every other
// route in this file.
router.post('/stop-run', async (req, res) => {
  const { projectId } = req.body || {};
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) return res.status(404).json({ error: 'project not found' });

  requestStop(projectId);
  console.log(`[pseo:stop-run] stop requested — projectId=${projectId} userId=${req.user.id}`);
  res.json({ stopped: true });
});

// "Check live again": re-runs only the live check for a page that was
// published but not confirmed live. No regenerate, no re-publish, no credits.
router.post('/recheck-live', async (req, res) => {
  const { entryId } = req.body || {};
  if (!entryId) return res.status(400).json({ error: 'entryId is required' });
  const { data: entry, error } = await supabase
    .from('lpb_pseo_entries')
    .select(RECHECK_COLUMNS)
    .eq('id', entryId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !entry) return res.status(404).json({ error: 'entry not found' });
  res.json(await recheckEntryLive(entry));
});

// ---- Stored site shell (siteShell.js): the client site's real header,
// footer and CSS, captured once and used to wrap every static/VPS page. ----

async function loadOwnedProject(projectId, userId) {
  const { data } = await supabase.from('lpb_projects').select('*').eq('id', projectId).eq('user_id', userId).single();
  return data || null;
}

// The shell without its (large) markup, for the settings card.
function shellSummary(shell) {
  if (!shell) return null;
  const { headerHtml, footerHtml, head, wrappers, analytics, ...rest } = shell;
  return {
    ...rest,
    hasHeader: Boolean(headerHtml),
    hasFooter: Boolean(footerHtml),
    cssFiles: (head || []).filter((h) => h.type === 'css').length,
    liveCssLinks: (head || []).filter((h) => h.type === 'link').length,
    analyticsTags: (analytics || []).length,
  };
}

router.get('/site-shell/:projectId', async (req, res) => {
  const project = await loadOwnedProject(req.params.projectId, req.user.id);
  if (!project) return res.status(404).json({ error: 'project not found' });
  res.json({ shell: shellSummary(project.site_shell) });
});

// A sample page wrapped in the stored shell (CSS inlined, no analytics tag),
// shown in a sandboxed iframe. Uses the newest saved page, else sample text.
router.get('/site-shell/:projectId/preview', async (req, res) => {
  const project = await loadOwnedProject(req.params.projectId, req.user.id);
  if (!project) return res.status(404).json({ error: 'project not found' });
  const siteShell = await loadSiteShell(project);
  if (!siteShell) return res.status(404).json({ error: 'No header & footer captured yet for this project.' });
  const { data: saved } = await supabase
    .from('lpb_pseo_entries')
    .select('keyword, generated_content')
    .eq('project_id', project.id)
    .not('generated_content', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1);
  const entry = saved?.[0] || { keyword: 'Sample page' };
  const content = entry.generated_content || {
    meta: { title: 'Sample page', description: '' },
    sections: [{ heading: 'How your pages will look', level: 'h2', bodyHtml: '<p>This is sample text. Your generated pages appear here, between your site\'s own header and footer.</p>' }],
    faq: [],
  };
  const { html } = renderStaticHtmlPage({ content, entry, companyName: project.company_name, siteProfile: { siteShell }, analytics: false });
  res.type('html').send(html);
});

// Captures the shell again, saves it, and re-publishes already-published
// static pages from their saved content in the background (no AI, no credits).
router.post('/site-shell/refresh', async (req, res) => {
  const { projectId } = req.body || {};
  const project = projectId && (await loadOwnedProject(projectId, req.user.id));
  if (!project) return res.status(404).json({ error: 'project not found' });
  if (!project.source_url) return res.status(400).json({ error: 'This project has no website URL to capture a header & footer from.' });
  if (isAutoRunActive(project.id)) return res.status(409).json({ error: 'Pages are being generated right now. Refresh the header & footer when the run has finished.' });

  let captured;
  try {
    captured = await captureSiteShell({ sourceUrl: project.source_url });
    await saveSiteShell({ projectId: project.id, ...captured });
  } catch (err) {
    console.error('[pseo:site-shell] capture failed:', err);
    return res.status(502).json({ error: `Could not capture the header & footer: ${err.message}` });
  }

  const [deploymentTarget, sourceTarget, entriesResult] = await Promise.all([
    getVerifiedDeploymentTarget(project.id),
    getVerifiedSourceTarget(project.id),
    supabase.from('lpb_pseo_entries').select('*').eq('project_id', project.id).eq('user_id', req.user.id),
  ]);
  const pages = staticPagesToRerender({ entries: entriesResult.data || [], deploymentTarget, sourceTarget });
  if (pages.length) {
    rerenderWithShell({ ...project, site_shell: captured.shell }, pages).catch((err) => console.error('[pseo:site-shell:rerender] job failed:', err));
  }
  res.json({ shell: shellSummary(captured.shell), rerenderingPages: pages.length });
});

// Re-publishes `pages` from saved content with the project's (new) shell.
// GitHub source: a few commits for all pages and one site rebuild
// (republishStaticPagesToGithub). VPS upload: one page at a time (no commits,
// no rebuild). Pages with a publish already in progress are counted as failed;
// pages with no saved content are skipped. Each failure/skip has a reason.
// -> rerenderSummary(): { total, done, failed, skipped, failedIds, problems }
async function rerenderWithShell(project, pages) {
  const logTag = `[pseo:site-shell:rerender] ${project.id}`;
  const siteProfile = await readSiteProfile(project);
  // Each page through the connection it was published with (targetChoice.js).
  const plan = planRerender({ pages, targets: await getVerifiedPublishTargets(project.id) });
  const failures = [];
  const fail = (entry, reason) => failures.push({ entryId: entry.id, keyword: entry.keyword || null, reason });

  const claimed = plan.githubPages.filter((entry) => beginEntryPublish(entry.id));
  for (const entry of plan.githubPages) if (!claimed.includes(entry)) fail(entry, 'a publish is already in progress for this page');
  try {
    const results = claimed.length ? await republishStaticPagesToGithub({ project, sourceTarget: plan.githubTarget, pages: claimed, siteProfile, logTag }) : [];
    for (const r of results) if (!r.ok) fail(claimed.find((e) => e.id === r.entryId) || { id: r.entryId }, r.error);
  } finally {
    for (const entry of claimed) endEntryPublish(entry.id);
  }

  for (const entry of plan.otherPages) {
    if (!beginEntryPublish(entry.id)) {
      fail(entry, 'a publish is already in progress for this page');
      continue;
    }
    try {
      const result = await publishViaConnectedTargets({ project, entry, content: entry.generated_content, blueprint: entry.page_blueprint, siteProfile, logTag: '[pseo:site-shell:rerender]' });
      if (!(result?.ok ?? result?.success)) fail(entry, result?.message || 'publish failed');
    } catch (err) {
      fail(entry, err.message);
    } finally {
      endEntryPublish(entry.id);
    }
  }
  return rerenderSummary(pages.length, failures, plan.skipped, logTag);
}

// Admin: capture a fresh shell for every project that publishes static
// pages (GitHub static / output folder, VPS upload), then re-render its
// published static pages — one site at a time, skipping active runs. Runs in
// the background; GET returns progress.
let captureAllJob = { running: false, startedAt: null, report: [] };
router.post('/admin/site-shells/capture-all', async (req, res) => {
  if (!isCreditAdmin(req.user)) return res.status(403).json({ error: 'Admins only.' });
  if (captureAllJob.running) return res.status(409).json({ error: 'Already running.', ...captureAllJob });
  let queue;
  try {
    queue = await loadShellProjects();
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  captureAllJob = { running: true, startedAt: new Date().toISOString(), kind: 'capture', report: [] };
  captureAllShells({
    projects: queue,
    onProgress: (report) => {
      captureAllJob.report = report;
    },
    deps: {
      isRunActive: isAutoRunActive,
      capture: captureSiteShell,
      save: saveSiteShell,
      loadEntries: async (project) => (await supabase.from('lpb_pseo_entries').select('*').eq('project_id', project.id)).data || [],
      rerender: rerenderWithShell,
    },
  })
    .catch((err) => console.error('[pseo:site-shell:capture-all] failed:', err))
    .finally(() => {
      captureAllJob.running = false;
    });
  res.json({ ...captureAllJob, projects: queue.length });
});

// Static/VPS projects with their verified targets (admin site-shell actions).
async function loadShellProjects() {
  const [{ data: projects, error }, { data: targets, error: targetsError }] = await Promise.all([
    supabase.from('lpb_projects').select('*').not('source_url', 'is', null),
    supabase.from('lpb_pseo_publish_targets').select('*').eq('status', 'verified'),
  ]);
  if (error || targetsError) throw new Error((error || targetsError).message);
  return (projects || [])
    .map((project) => {
      const own = (targets || []).filter((t) => t.project_id === project.id);
      return { project, deploymentTarget: pickDeploymentTarget(own), sourceTarget: pickSourceTarget(own) };
    })
    .filter(projectUsesShell);
}

// Admin "Retry failed pages": every published static page whose stamped
// site_shell_hash is missing or differs from its project's current shell
// (a failed re-render, or published before the shell) is re-rendered from
// saved content (no AI, no credits), one site at a time, skipping projects
// with an active run. Read from the database, so it survives restarts.
router.post('/admin/site-shells/retry-failed', async (req, res) => {
  if (!isCreditAdmin(req.user)) return res.status(403).json({ error: 'Admins only.' });
  if (captureAllJob.running) return res.status(409).json({ error: 'Already running.', ...captureAllJob });
  let queue;
  try {
    queue = (await loadShellProjects()).filter(({ project }) => project.site_shell?.hash);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  captureAllJob = { running: true, startedAt: new Date().toISOString(), kind: 'retry', report: [] };
  retryPagesNotOnShell({
    projects: queue,
    onProgress: (report) => {
      captureAllJob.report = report;
    },
    deps: {
      isRunActive: isAutoRunActive,
      loadEntries: async (project) => (await supabase.from('lpb_pseo_entries').select('*').eq('project_id', project.id)).data || [],
      rerender: rerenderWithShell,
    },
  })
    .catch((err) => console.error('[pseo:site-shell:retry-failed] failed:', err))
    .finally(() => {
      captureAllJob.running = false;
    });
  res.json({ ...captureAllJob, projects: queue.length });
});

// Admin: check which public URL serves each GitHub connection's pages
// (urlProbe.js), one connection at a time, skipping projects with an active
// run. Shares the background job (and its progress report) with the
// header & footer actions above.
router.post('/admin/site-shells/check-urls', async (req, res) => {
  if (!isCreditAdmin(req.user)) return res.status(403).json({ error: 'Admins only.' });
  if (captureAllJob.running) return res.status(409).json({ error: 'Already running.', ...captureAllJob });
  const [{ data: projects, error }, { data: targets, error: targetsError }] = await Promise.all([
    supabase.from('lpb_projects').select('id, source_url').not('source_url', 'is', null),
    supabase.from('lpb_pseo_publish_targets').select('*').eq('status', 'verified').eq('method', 'github'),
  ]);
  if (error || targetsError) return res.status(500).json({ error: (error || targetsError).message });
  const byId = new Map((projects || []).map((p) => [p.id, p]));
  const items = (targets || []).filter((t) => byId.has(t.project_id)).map((target) => ({ target, project: byId.get(target.project_id) }));
  captureAllJob = { running: true, startedAt: new Date().toISOString(), kind: 'urls', report: [] };
  checkAllConnections({
    items,
    onProgress: (report) => {
      captureAllJob.report = report;
    },
    deps: { isRunActive: isAutoRunActive, run: ({ target, project }) => runUrlCheck({ target, project }) },
  })
    .catch((err) => console.error('[pseo:url-check:all] failed:', err))
    .finally(() => {
      captureAllJob.running = false;
    });
  res.json({ ...captureAllJob, connections: items.length });
});

router.get('/admin/site-shells/capture-all', async (req, res) => {
  if (!isCreditAdmin(req.user)) return res.status(403).json({ error: 'Admins only.' });
  res.json(captureAllJob);
});

router.post('/site-shell/approve', async (req, res) => {
  const { projectId, hash } = req.body || {};
  const project = projectId && (await loadOwnedProject(projectId, req.user.id));
  if (!project) return res.status(404).json({ error: 'project not found' });
  if (!project.site_shell || project.site_shell.hash !== hash) return res.status(409).json({ error: 'The header & footer changed since you looked at it. Check the preview again.' });
  const site_shell = { ...project.site_shell, approvedAt: new Date().toISOString() };
  const { error } = await supabase.from('lpb_projects').update({ site_shell }).eq('id', project.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ shell: shellSummary(site_shell) });
});

export default router;
