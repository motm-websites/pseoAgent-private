import crypto from 'node:crypto';
import multer from 'multer';
import { supabase } from '../lib/supabase.js';
import { createRouter } from '../lib/asyncHandler.js';
import { buildAiConfig } from './publishEntry.js';
import { getVerifiedPublishTargets } from './publishTargets.js';
import { startResumeRun, isAutoRunActive, BULK_PLAN_STATUS, DRIP_WAITING_STATUS } from './autoRunner.js';
import { checkBatchCredits } from '../billing/creditCharge.js';
import { snapshotGenerationOptions, saveGenerationOptions } from './generationOptions.js';
import { isAdminUser } from '../lib/admin.js';
import { listSitePages, flagKeywordsOnSite, sitePagePhrases } from './siteInventory.js';
import { getContentType, contentTypeOptions } from './contentTypes.js';
import {
  MAX_DRIP_KEYWORDS,
  DRIP_ENABLED,
  CAMPAIGN_STATUS,
  validateDripSettings,
  initialLastRunDate,
  summarizeCampaign,
  isCampaignRunning,
  defaultDeps as dripDeps,
  pauseCampaign,
  resumeCampaign,
  cancelCampaign,
  runCampaignNow,
} from './dripCampaigns.js';
import {
  parseKeywordFile,
  dedupeKeywords,
  researchKeywords,
  checkRelevance,
  validateBulkStartKeywords,
  keywordContentType,
  MAX_BULK_KEYWORDS,
  MAX_RESEARCH_KEYWORDS,
  RESEARCH_TARGET,
  SUPPORTED_EXTENSIONS,
} from './bulkKeywords.js';

// "Automated pages" — mounted at /api/pseo/bulk (behind requireAuth, like
// every /api route). A separate router on purpose: the existing flows in
// pseoRoutes.js are not touched.
//
//   GET  /content-types      → { types: [{ id, label, shortDescription }] } (contentTypes.js)
//   POST /prepare            multipart { projectId, file? , count?, contentType? }
//        → { jobId }. With a file: parse it. Without: AI keyword research.
//        Then dedupe + relevance check. Runs in the background because
//        research with web search can take a few minutes.
//   GET  /prepare/:jobId     → { status, step, result?, error? }
//   POST /start              { projectId, keywords: [{ keyword, topic?, page_type? }] }
//        → creates a new plan (status 'bulk') with every keyword queued and
//        starts the existing sequential run (autoRunner), which skips failed
//        pages for bulk plans.
//
//   Daily drip (dripCampaigns.js): the same reviewed list, spread over days.
//   POST  /drip/start            { projectId, keywords, pagesPerDay, publishHour?, timezone?, startNow? }
//   GET   /drip/project/:projectId → { campaigns: [summary], schedulerOn }
//   POST  /drip/:id/pause | /resume | /cancel | /run-now
//   PATCH /drip/:id              { pagesPerDay?, publishHour?, timezone? }
//   GET   /drip-admin/upcoming   admin only: running and upcoming batches, to
//                                time a deploy around them.

const LOG = '[pseo:bulk]';
const router = createRouter();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// In-memory jobs, same "progress lives in this process" approach as
// autoRunner's activeRuns. A server restart loses a running job; the user
// just clicks the button again (nothing was written to the database).
const JOB_TTL_MS = 60 * 60 * 1000;
const jobs = new Map();
const activePrepareByProject = new Map();

function sweepJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) if (now - job.createdAt > JOB_TTL_MS) jobs.delete(id);
}

async function loadOwnedProject(projectId, userId) {
  if (!projectId) return null;
  const { data, error } = await supabase.from('lpb_projects').select('*').eq('id', projectId).eq('user_id', userId).single();
  if (error || !data) return null;
  return data;
}

// Same site context POST /plans gives the planner.
async function loadSiteContext(project) {
  const { data: latestGeneration } = await supabase
    .from('lpb_generations')
    .select('company_data, scraped_text')
    .eq('project_id', project.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const companyData = latestGeneration?.company_data;
  return {
    companyName: project.company_name,
    liveUrl: project.live_url,
    companyData: typeof companyData === 'string' ? companyData : companyData ? JSON.stringify(companyData) : null,
    scrapedText: latestGeneration?.scraped_text || null,
  };
}

async function loadProjectKeywords(projectId) {
  const { data, error } = await supabase.from('lpb_pseo_entries').select('keyword').eq('project_id', projectId);
  if (error) throw new Error(error.message);
  return (data || []).map((e) => e.keyword).filter(Boolean);
}

router.get('/content-types', (req, res) => {
  res.json({ types: contentTypeOptions() });
});

router.post('/prepare', upload.single('file'), async (req, res) => {
  sweepJobs();
  const project = await loadOwnedProject(req.body?.projectId, req.user.id);
  if (!project) return res.status(404).json({ error: 'project not found' });

  if (activePrepareByProject.has(project.id)) {
    const running = jobs.get(activePrepareByProject.get(project.id));
    if (running && running.status === 'running') return res.json({ jobId: running.id, alreadyRunning: true });
  }

  // A bad file is reported right away, not through the job.
  let parsed = null;
  if (req.file) {
    try {
      parsed = await parseKeywordFile({ buffer: req.file.buffer, filename: req.file.originalname });
    } catch (err) {
      return res.status(400).json({ error: err.message, supported: SUPPORTED_EXTENSIONS });
    }
    console.log(`${LOG} file parsed — projectId=${project.id} file="${req.file.originalname}" candidates=${parsed.candidates.length}`);
  }

  // The chosen content type (contentTypes.js); null = research and pages as before.
  const contentType = getContentType(req.body?.contentType)?.id || null;
  const count = Math.min(MAX_RESEARCH_KEYWORDS, Math.max(1, Math.floor(Number(req.body?.count)) || RESEARCH_TARGET));
  const job = { id: crypto.randomUUID(), userId: req.user.id, projectId: project.id, status: 'running', step: 'Starting', createdAt: Date.now(), result: null, error: null };
  jobs.set(job.id, job);
  activePrepareByProject.set(project.id, job.id);

  (async () => {
    const aiConfig = buildAiConfig(project);
    const site = await loadSiteContext(project);
    const existing = await loadProjectKeywords(project.id);
    // Pages already on the website (sitemap, or a small crawl), so no
    // keyword becomes a second page about the same thing.
    job.step = 'Reading the pages already on your website';
    const sitePages = await listSitePages(project.source_url || project.live_url).catch((err) => {
      console.error(`${LOG} site inventory failed — projectId=${project.id}: ${err.message}`);
      return { pages: [], source: 'none', note: 'Your website could not be read, so keywords were not checked against its existing pages.' };
    });
    let keywords;
    let removed;
    let warnings;
    let webSearchUsed = null;
    let source;
    let tooMany = 0;
    if (parsed) {
      source = 'file';
      job.step = 'Removing duplicates';
      const d = dedupeKeywords(parsed.candidates, existing);
      // A file: the chosen type applies to every keyword ('mixed' = the AI
      // picks each page's type when it is generated, bulkEntryNotes.js).
      keywords = d.kept.map((k) => ({ ...k, ...keywordContentType(contentType) }));
      removed = d.removed;
      warnings = [...parsed.warnings, ...d.warnings];
      // A file may hold up to MAX_DRIP_KEYWORDS: "Spread over days" takes
      // them all; "Generate all now" still takes MAX_BULK_KEYWORDS (the
      // review screen says so).
      if (keywords.length > MAX_DRIP_KEYWORDS) {
        tooMany = keywords.length - MAX_DRIP_KEYWORDS;
        keywords = keywords.slice(0, MAX_DRIP_KEYWORDS);
        warnings.unshift(`Your file has more than ${MAX_DRIP_KEYWORDS} keywords. Only the first ${MAX_DRIP_KEYWORDS} are shown; upload the rest as another batch after this one.`);
      }
    } else {
      source = 'research';
      const r = await researchKeywords({ site, count, existingKeywords: [...existing, ...sitePagePhrases(sitePages.pages)], aiConfig, contentType, onProgress: (s) => (job.step = s) });
      keywords = r.keywords;
      removed = r.removed;
      warnings = r.warnings;
      webSearchUsed = r.webSearchUsed;
    }
    job.step = 'Checking keywords against your existing pages';
    const onSite = flagKeywordsOnSite(keywords, sitePages.pages);
    keywords = onSite.items;
    if (sitePages.note) warnings.unshift(sitePages.note);
    else if (onSite.flagged) warnings.unshift(`${onSite.flagged} keyword(s) look like pages your website already has (checked ${sitePages.pages.length} existing pages). They are marked below; remove them or keep them.`);
    job.step = 'Checking each keyword fits your site';
    const rel = await checkRelevance({ site, items: keywords, aiConfig });
    job.result = { source, contentType, keywords: rel.items, removed, warnings: [...warnings, ...rel.warnings], webSearchUsed, maxKeywords: MAX_BULK_KEYWORDS, maxDripKeywords: MAX_DRIP_KEYWORDS, tooMany, sitePagesChecked: sitePages.pages.length, sitePagesSource: sitePages.source };
    job.status = 'done';
    job.step = 'Done';
    console.log(`${LOG} prepare done — projectId=${project.id} source=${source} contentType=${contentType || 'none'} keywords=${rel.items.length} removed=${removed.length}`);
  })()
    .catch((err) => {
      console.error(`${LOG} prepare failed — projectId=${project.id}:`, err);
      job.status = 'failed';
      job.error = `Could not prepare keywords: ${err.message}`;
    })
    .finally(() => {
      if (activePrepareByProject.get(project.id) === job.id) activePrepareByProject.delete(project.id);
    });

  res.json({ jobId: job.id });
});

router.get('/prepare/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.userId !== req.user.id) return res.status(404).json({ error: 'This keyword job has expired. Please start again.' });
  res.json({ status: job.status, step: job.step, result: job.result, error: job.error });
});

// Checks shared by "Generate all now" and "Spread over days", then saves the
// reviewed list as a new 'bulk' plan. Nothing is written until every check
// passes. → { error: { status, body } } | { plan, rows, removed }
async function createBulkPlan({ project, userId, keywords, maxKeywords, drip = false, requireIdle = true }) {
  const validation = validateBulkStartKeywords(keywords, { max: maxKeywords });
  if (!validation.ok) return { error: { status: 400, body: { error: validation.error } } };

  // A drip campaign that starts tomorrow does not need the project idle now.
  if (requireIdle && isAutoRunActive(project.id)) {
    return { error: { status: 409, body: { error: 'Pages are already being generated for this project. Wait for that run to finish (or stop it) and try again.' } } };
  }

  const targets = await getVerifiedPublishTargets(project.id);
  if (!targets.length) {
    return { error: { status: 400, body: { error: 'This project has no connected publishing target yet. Connect one under Connections first, so pages have somewhere to go.' } } };
  }

  const existing = await loadProjectKeywords(project.id);
  const { kept, removed } = dedupeKeywords(validation.items, existing);
  if (!kept.length) return { error: { status: 400, body: { error: 'Every keyword is a duplicate of one already in this project.', removed } } };

  const creditCheck = await checkBatchCredits({ project, pages: kept.length });
  if (creditCheck.needed != null) {
    console.log(`${LOG} credits — ${kept.length} page(s) × ${creditCheck.perPage} = ${creditCheck.needed}, available ${creditCheck.available}${creditCheck.fits ? '' : ` — ${creditCheck.mode === 'enforce' ? 'refused' : 'shadow: would be refused'}`}`);
  }
  if (!creditCheck.ok) {
    return { error: { status: 402, body: { error: `Not enough credits: ${kept.length} page(s) need ${creditCheck.needed} credits and ${creditCheck.available} are available.`, code: 'insufficient_credits', needed: creditCheck.needed, available: creditCheck.available } } };
  }

  const { data: latestPlan, error: latestPlanError } = await supabase
    .from('lpb_pseo_plans')
    .select('month_index')
    .eq('project_id', project.id)
    .order('month_index', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestPlanError) return { error: { status: 500, body: { error: latestPlanError.message } } };

  const { data: plan, error: planError } = await supabase
    .from('lpb_pseo_plans')
    .insert({ project_id: project.id, user_id: userId, month_index: (latestPlan?.month_index || 0) + 1, status: BULK_PLAN_STATUS })
    .select()
    .single();
  if (planError) return { error: { status: 500, body: { error: planError.message } } };
  // The model + Content Preferences every page of this batch is made with
  // (generationOptions.js): what the project has now, saved by the page just
  // before this request.
  const options = snapshotGenerationOptions(project);
  await saveGenerationOptions('lpb_pseo_plans', plan.id, options, { logTag: LOG });

  // created_at is the run order (autoRunner and the drip campaign sort by
  // it). One multi-row insert gives every row the same now(), so each row
  // gets its own timestamp, 1 ms apart, to keep the user's order. Drip pages
  // wait as 'pending' / 'drip_waiting' until their day's batch is released.
  const base = Date.now();
  const rows = kept.map((k, i) => ({
    plan_id: plan.id,
    project_id: project.id,
    user_id: userId,
    keyword: k.keyword,
    // Typed/uploaded/edited by the user: used exactly as written (exactKeyword.js).
    exact_keyword: k.exact === false ? null : k.keyword,
    topic: k.topic || null,
    page_type: k.page_type || null,
    // Only when a type was chosen, so a batch without one is saved exactly as before.
    ...(k.content_type ? { content_type: k.content_type } : {}),
    status: drip ? 'pending' : 'approved',
    generation_status: drip ? DRIP_WAITING_STATUS : 'queued',
    created_at: new Date(base + i).toISOString(),
  }));
  let entriesError = null;
  for (let i = 0; i < rows.length && !entriesError; i += 500) {
    ({ error: entriesError } = await supabase.from('lpb_pseo_entries').insert(rows.slice(i, i + 500)));
  }
  if (entriesError) {
    console.error(`${LOG} entry insert failed — removing the plan ${plan.id}:`, entriesError);
    await removePlan(plan.id);
    return { error: { status: 500, body: { error: entriesError.message } } };
  }
  return { plan, rows, removed, options };
}

async function removePlan(planId) {
  await supabase.from('lpb_pseo_entries').delete().eq('plan_id', planId);
  await supabase.from('lpb_pseo_plans').delete().eq('id', planId);
}

router.post('/start', async (req, res) => {
  const { projectId, keywords } = req.body || {};
  const project = await loadOwnedProject(projectId, req.user.id);
  if (!project) return res.status(404).json({ error: 'project not found' });

  const created = await createBulkPlan({ project, userId: req.user.id, keywords, maxKeywords: MAX_BULK_KEYWORDS });
  if (created.error) return res.status(created.error.status).json(created.error.body);
  const { plan, rows, removed } = created;

  const result = startResumeRun({ project });
  console.log(`${LOG} start — projectId=${project.id} planId=${plan.id} pages=${rows.length} removed=${removed.length} started=${result.started}`);
  if (!result.started) {
    // A run began between the check above and here. The pages are saved and
    // queued; Resume on the run page picks them up.
    return res.status(409).json({ error: 'Another run started at the same moment. Your keywords are saved: open the run page and click Resume when it finishes.', planId: plan.id, queued: rows.length });
  }
  res.json({ started: true, planId: plan.id, queued: rows.length, removed });
});

// ---------------------------------------------------------------------------
// Daily drip
// ---------------------------------------------------------------------------

const OPEN_STATUSES = [CAMPAIGN_STATUS.active, CAMPAIGN_STATUS.paused];

async function loadOwnedCampaign(id, userId) {
  const { data, error } = await supabase.from('lpb_pseo_drip_campaigns').select('*').eq('id', id).eq('user_id', userId).maybeSingle();
  if (error || !data) return null;
  return data;
}

async function campaignSummary(campaign) {
  const entries = await dripDeps.fetchPlanEntries(campaign.plan_id);
  return summarizeCampaign({ campaign, entries, running: isCampaignRunning(campaign.id) });
}

router.post('/drip/start', async (req, res) => {
  const { projectId, keywords, pagesPerDay, publishHour, timezone, startNow } = req.body || {};
  const project = await loadOwnedProject(projectId, req.user.id);
  if (!project) return res.status(404).json({ error: 'project not found' });

  const settings = validateDripSettings({ pagesPerDay, publishHour, timezone });
  if (!settings.ok) return res.status(400).json({ error: settings.error });

  const { data: open, error: openError } = await supabase.from('lpb_pseo_drip_campaigns').select('id').eq('project_id', project.id).in('status', OPEN_STATUSES).limit(1);
  if (openError) return res.status(500).json({ error: openError.message });
  if (open?.length) return res.status(409).json({ error: 'This project already has a daily campaign. Cancel it, or wait for it to finish, before starting another.' });

  const created = await createBulkPlan({ project, userId: req.user.id, keywords, maxKeywords: MAX_DRIP_KEYWORDS, drip: true, requireIdle: Boolean(startNow) });
  if (created.error) return res.status(created.error.status).json(created.error.body);
  const { plan, rows, removed, options } = created;

  const { pagesPerDay: perDay, publishHour: hour, timezone: tz } = settings.value;
  const { data: campaign, error: campaignError } = await supabase
    .from('lpb_pseo_drip_campaigns')
    .insert({
      project_id: project.id,
      user_id: req.user.id,
      plan_id: plan.id,
      pages_per_day: perDay,
      publish_hour: hour,
      timezone: tz,
      status: CAMPAIGN_STATUS.active,
      total_pages: rows.length,
      last_run_date: initialLastRunDate({ publishHour: hour, timezone: tz, startNow: Boolean(startNow) }),
    })
    .select()
    .single();
  if (campaignError) {
    console.error(`${LOG} drip campaign insert failed — removing the plan ${plan.id}:`, campaignError);
    await removePlan(plan.id);
    return res.status(500).json({ error: campaignError.message });
  }
  // Snapshot at start: every day's batch uses this model + preferences.
  await saveGenerationOptions('lpb_pseo_drip_campaigns', campaign.id, options, { logTag: LOG });
  campaign.generation_options = options;

  let firstBatch = null;
  if (startNow) {
    const r = await runCampaignNow(campaign);
    firstBatch = r.ok ? r.tick : { error: r.error };
  }
  console.log(`${LOG} drip start — projectId=${project.id} campaign=${campaign.id} pages=${rows.length} perDay=${perDay} hour=${hour} tz=${tz} startNow=${Boolean(startNow)}`);
  res.json({ started: true, campaign: await campaignSummary(campaign), removed, firstBatch, schedulerOn: DRIP_ENABLED });
});

router.get('/drip/project/:projectId', async (req, res) => {
  const project = await loadOwnedProject(req.params.projectId, req.user.id);
  if (!project) return res.status(404).json({ error: 'project not found' });
  const { data, error } = await supabase.from('lpb_pseo_drip_campaigns').select('*').eq('project_id', project.id).order('created_at', { ascending: false }).limit(5);
  if (error) return res.status(500).json({ error: error.message });
  const campaigns = [];
  for (const c of data || []) campaigns.push(await campaignSummary(c));
  res.json({ campaigns, schedulerOn: DRIP_ENABLED });
});

const ACTIONS = { pause: pauseCampaign, resume: resumeCampaign, cancel: cancelCampaign, 'run-now': runCampaignNow };
for (const [name, fn] of Object.entries(ACTIONS)) {
  router.post(`/drip/:id/${name}`, async (req, res) => {
    const campaign = await loadOwnedCampaign(req.params.id, req.user.id);
    if (!campaign) return res.status(404).json({ error: 'campaign not found' });
    const r = await fn(campaign);
    console.log(`${LOG} drip ${name} — campaign=${campaign.id} ok=${r.ok}${r.error ? ` error="${r.error}"` : ''}`);
    if (!r.ok) return res.status(409).json({ error: r.error });
    res.json({ ok: true, campaign: await campaignSummary(await loadOwnedCampaign(campaign.id, req.user.id)) });
  });
}

router.patch('/drip/:id', async (req, res) => {
  const campaign = await loadOwnedCampaign(req.params.id, req.user.id);
  if (!campaign) return res.status(404).json({ error: 'campaign not found' });
  if (!OPEN_STATUSES.includes(campaign.status)) return res.status(409).json({ error: `This campaign is ${campaign.status}.` });
  const settings = validateDripSettings(req.body || {}, { partial: true });
  if (!settings.ok) return res.status(400).json({ error: settings.error });
  const fields = {};
  if (settings.value.pagesPerDay !== undefined) fields.pages_per_day = settings.value.pagesPerDay;
  if (settings.value.publishHour !== undefined) fields.publish_hour = settings.value.publishHour;
  if (settings.value.timezone !== undefined) fields.timezone = settings.value.timezone;
  if (!Object.keys(fields).length) return res.status(400).json({ error: 'Nothing to change.' });
  await dripDeps.updateCampaign(campaign.id, fields);
  console.log(`${LOG} drip settings — campaign=${campaign.id} ${JSON.stringify(fields)}`);
  res.json({ ok: true, campaign: await campaignSummary(await loadOwnedCampaign(campaign.id, req.user.id)) });
});

router.get('/drip-admin/upcoming', async (req, res) => {
  if (!isAdminUser(req.user.id)) return res.status(403).json({ error: 'admin only' });
  const { data, error } = await supabase.from('lpb_pseo_drip_campaigns').select('*').eq('status', CAMPAIGN_STATUS.active);
  if (error) return res.status(500).json({ error: error.message });
  const campaigns = [];
  for (const c of data || []) {
    const s = await campaignSummary(c);
    campaigns.push({ id: s.id, projectId: s.projectId, running: s.running, nextBatch: s.nextBatch, day: s.day, totalDays: s.totalDays });
  }
  res.json({ schedulerOn: DRIP_ENABLED, runningNow: campaigns.filter((c) => c.running).length, campaigns });
});

export default router;
