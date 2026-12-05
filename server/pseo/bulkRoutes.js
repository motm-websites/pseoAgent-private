import crypto from 'node:crypto';
import multer from 'multer';
import { supabase } from '../lib/supabase.js';
import { createRouter } from '../lib/asyncHandler.js';
import { buildAiConfig } from './publishEntry.js';
import { getVerifiedPublishTargets } from './publishTargets.js';
import { startResumeRun, isAutoRunActive, BULK_PLAN_STATUS } from './autoRunner.js';
import { checkBatchCredits } from '../billing/creditCharge.js';
import {
  parseKeywordFile,
  dedupeKeywords,
  researchKeywords,
  checkRelevance,
  validateBulkStartKeywords,
  MAX_BULK_KEYWORDS,
  RESEARCH_TARGET,
  SUPPORTED_EXTENSIONS,
} from './bulkKeywords.js';

// "Automated pages" — mounted at /api/pseo/bulk (behind requireAuth, like
// every /api route). A separate router on purpose: the existing flows in
// pseoRoutes.js are not touched.
//
//   POST /prepare            multipart { projectId, file? , count? }
//        → { jobId }. With a file: parse it. Without: AI keyword research.
//        Then dedupe + relevance check. Runs in the background because
//        research with web search can take a few minutes.
//   GET  /prepare/:jobId     → { status, step, result?, error? }
//   POST /start              { projectId, keywords: [{ keyword, topic?, page_type? }] }
//        → creates a new plan (status 'bulk') with every keyword queued and
//        starts the existing sequential run (autoRunner), which skips failed
//        pages for bulk plans.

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

  const count = Math.min(MAX_BULK_KEYWORDS, Math.max(1, Number(req.body?.count) || RESEARCH_TARGET));
  const job = { id: crypto.randomUUID(), userId: req.user.id, projectId: project.id, status: 'running', step: 'Starting', createdAt: Date.now(), result: null, error: null };
  jobs.set(job.id, job);
  activePrepareByProject.set(project.id, job.id);

  (async () => {
    const aiConfig = buildAiConfig(project);
    const site = await loadSiteContext(project);
    const existing = await loadProjectKeywords(project.id);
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
      keywords = d.kept;
      removed = d.removed;
      warnings = [...parsed.warnings, ...d.warnings];
      if (keywords.length > MAX_BULK_KEYWORDS) {
        tooMany = keywords.length - MAX_BULK_KEYWORDS;
        keywords = keywords.slice(0, MAX_BULK_KEYWORDS);
        warnings.unshift(`Your file has more than ${MAX_BULK_KEYWORDS} keywords. Only the first ${MAX_BULK_KEYWORDS} are shown; upload the rest as another batch after this one.`);
      }
    } else {
      source = 'research';
      const r = await researchKeywords({ site, count, existingKeywords: existing, aiConfig, onProgress: (s) => (job.step = s) });
      keywords = r.keywords;
      removed = r.removed;
      warnings = r.warnings;
      webSearchUsed = r.webSearchUsed;
    }
    job.step = 'Checking each keyword fits your site';
    const rel = await checkRelevance({ site, items: keywords, aiConfig });
    job.result = { source, keywords: rel.items, removed, warnings: [...warnings, ...rel.warnings], webSearchUsed, maxKeywords: MAX_BULK_KEYWORDS, tooMany };
    job.status = 'done';
    job.step = 'Done';
    console.log(`${LOG} prepare done — projectId=${project.id} source=${source} keywords=${rel.items.length} removed=${removed.length}`);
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

router.post('/start', async (req, res) => {
  const { projectId, keywords } = req.body || {};
  const project = await loadOwnedProject(projectId, req.user.id);
  if (!project) return res.status(404).json({ error: 'project not found' });

  const validation = validateBulkStartKeywords(keywords);
  if (!validation.ok) return res.status(400).json({ error: validation.error });

  // Everything below is checked before anything is written.
  if (isAutoRunActive(project.id)) {
    return res.status(409).json({ error: 'Pages are already being generated for this project. Wait for that run to finish (or stop it) and try again.' });
  }

  const targets = await getVerifiedPublishTargets(project.id);
  if (!targets.length) {
    return res.status(400).json({ error: 'This project has no connected publishing target yet. Connect one under Connections first, so pages have somewhere to go.' });
  }

  const existing = await loadProjectKeywords(project.id);
  const { kept, removed } = dedupeKeywords(validation.items, existing);
  if (!kept.length) return res.status(400).json({ error: 'Every keyword is a duplicate of one already in this project.', removed });

  const creditCheck = await checkBatchCredits({ project, pages: kept.length });
  if (creditCheck.needed != null) {
    console.log(`${LOG} credits — ${kept.length} page(s) × ${creditCheck.perPage} = ${creditCheck.needed}, available ${creditCheck.available}${creditCheck.fits ? '' : ` — ${creditCheck.mode === 'enforce' ? 'refused' : 'shadow: would be refused'}`}`);
  }
  if (!creditCheck.ok) {
    return res.status(402).json({ error: `Not enough credits: ${kept.length} page(s) need ${creditCheck.needed} credits and ${creditCheck.available} are available.`, code: 'insufficient_credits', needed: creditCheck.needed, available: creditCheck.available });
  }

  const { data: latestPlan, error: latestPlanError } = await supabase
    .from('lpb_pseo_plans')
    .select('month_index')
    .eq('project_id', project.id)
    .order('month_index', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestPlanError) return res.status(500).json({ error: latestPlanError.message });

  const { data: plan, error: planError } = await supabase
    .from('lpb_pseo_plans')
    .insert({ project_id: project.id, user_id: req.user.id, month_index: (latestPlan?.month_index || 0) + 1, status: BULK_PLAN_STATUS })
    .select()
    .single();
  if (planError) return res.status(500).json({ error: planError.message });

  // created_at is the run order (autoRunner sorts by it). One multi-row
  // insert gives every row the same now(), so each row gets its own
  // timestamp, 1 ms apart, to keep the user's order.
  const base = Date.now();
  const rows = kept.map((k, i) => ({
    plan_id: plan.id,
    project_id: project.id,
    user_id: req.user.id,
    keyword: k.keyword,
    topic: k.topic || null,
    page_type: k.page_type || null,
    status: 'approved',
    generation_status: 'queued',
    created_at: new Date(base + i).toISOString(),
  }));
  const { error: entriesError } = await supabase.from('lpb_pseo_entries').insert(rows);
  if (entriesError) {
    console.error(`${LOG} entry insert failed — removing the empty plan ${plan.id}:`, entriesError);
    await supabase.from('lpb_pseo_entries').delete().eq('plan_id', plan.id);
    await supabase.from('lpb_pseo_plans').delete().eq('id', plan.id);
    return res.status(500).json({ error: entriesError.message });
  }

  const result = startResumeRun({ project });
  console.log(`${LOG} start — projectId=${project.id} planId=${plan.id} pages=${rows.length} removed=${removed.length} started=${result.started}`);
  if (!result.started) {
    // A run began between the check above and here. The pages are saved and
    // queued; Resume on the run page picks them up.
    return res.status(409).json({ error: 'Another run started at the same moment. Your keywords are saved: open the run page and click Resume when it finishes.', planId: plan.id, queued: rows.length });
  }
  res.json({ started: true, planId: plan.id, queued: rows.length, removed });
});

export default router;
