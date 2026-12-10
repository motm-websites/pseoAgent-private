import { supabase } from './supabaseClient.js';

// Absolute base URL for the existing Express backend — blank in local dev
// (Vite's own /api proxy, vite.config.js, handles it) or when this frontend
// is deployed on the same origin as the backend; set via VITE_API_BASE_URL
// when deployed to a different origin (see .env.example). This is the one
// difference from the old client/src/api.js's fetch calls (which assumed
// same-origin/proxy always) — everything else in this file is a direct,
// unmodified reuse of the existing backend contract.
const API_BASE = import.meta.env.VITE_API_BASE_URL || '';

// Every request needs the current Supabase session's access token —
// req.user on the backend is derived entirely from this header (see
// server/lib/auth.js). Re-read on every call rather than cached, since
// Supabase's client refreshes the token in the background and a stale one
// would just 401.
async function authHeaders() {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// QuickSEO's own public "Contact us" form (pages/Contact.jsx) — POST
// /api/contact-requests (server/routes/contact.js), public/unauthenticated
// (a homepage visitor isn't signed in), stored in lpb_pseo_contact_requests
// for the team to follow up. No auth header — this is deliberately callable
// from a signed-out visitor.
export async function submitContactRequest({ name, email, company, message }) {
  const res = await fetch(`${API_BASE}/api/contact-requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email, company, message }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not submit this request');
  return data;
}

// { id, company_name, live_url, ... } per project — used here only to
// resolve a project's display name (PseoAgentConnections.jsx); the
// dashboard/project-card UI that made heavier use of this response shape
// lives in the old Landing Page Builder client, not here.
export async function fetchProjects() {
  const res = await fetch(`${API_BASE}/api/projects`, { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load projects');
  return res.json();
}

// The full "keyword -> live page" pipeline (server/pseo/pseoRoutes.js's
// POST /api/pseo/publish) — reuses saved generated_content when present
// (fast) or generates it fresh (2-4 minutes); the caller can't tell which in
// advance. Also what the "Retry Page" action calls for a failed entry.
// The server only queues the page (per-site publish queue) and answers at once
// with { queued, alreadyQueued, publishing, position }; the outcome lands on
// the page row, which the Run page polls.
export async function publishPseoEntry(projectId, entryId) {
  const res = await fetch(`${API_BASE}/api/pseo/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, entryId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to publish page');
  return data;
}

// Regenerate feature — regenerates the SAME entry/keyword with a genuinely
// new attempt (server/pseo/pseoRoutes.js's POST /regenerate). The server
// always analyzes the entry's current content automatically and combines
// that with `feedback` when it's a non-blank string (never a replacement
// for the automatic analysis) — a blank/omitted feedback still produces a
// real, improved attempt, not a blind re-roll. Same entry id/keyword
// throughout; never creates a second entry. The previous live page stays
// untouched until the new content passes validation and publishes
// successfully.
export async function regeneratePseoEntry(projectId, entryId, feedback) {
  const res = await fetch(`${API_BASE}/api/pseo/regenerate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, entryId, feedback: feedback || undefined }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to regenerate this page');
  return data;
}

// Permanent-delete feature — removes a PSEO page from every system PSEO
// Agent actually controls (GitHub route/component/posts-array entry, any
// stale fallback file, connected VPS/WordPress deployment targets) before
// soft-deleting the database record (server/pseo/pseoRoutes.js's DELETE
// /entries/:id/permanent). Distinct from removePseoEntry() above, which
// only ever removes a not-yet-started candidate during keyword review.
// Returns { ok, entry, cleanup: { github, deployment, verification } } —
// `cleanup` is worth surfacing so the user can see what was actually
// removed vs. still pending external deployment.
export async function deletePseoEntryPermanent(entryId) {
  const res = await fetch(`${API_BASE}/api/pseo/entries/${entryId}/permanent`, {
    method: 'DELETE',
    headers: await authHeaders(),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to delete this page');
  return data;
}

// Safe (never-secret) connection status for EVERY publishing target
// connected to a project — an array, since a project can hold both a
// 'github' SOURCE connection and a separate 'vercel'/'vps'/'wordpress'
// DEPLOYMENT connection at once. Empty array if none are connected yet.
export async function fetchPublishTargets(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/publish-targets/${projectId}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load publishing connections');
  return data;
}

// Content Preferences page — saved preferences plus what the project's
// verified publishing method supports ({ contentPreferences, publishMethod,
// capabilities }).
export async function fetchContentPreferences(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/projects/${encodeURIComponent(projectId)}/content-preferences`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load content preferences');
  return data;
}

// Stored site shell (the client site's real header, footer and CSS that
// static pages are wrapped in). { shell: summary | null }
export async function fetchSiteShell(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/site-shell/${encodeURIComponent(projectId)}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load the header & footer');
  return data;
}

// HTML of a sample page wrapped in the stored shell, for a sandboxed iframe.
export async function fetchSiteShellPreview(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/site-shell/${encodeURIComponent(projectId)}/preview`, { headers: await authHeaders() });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Failed to load the preview');
  return res.text();
}

// Captures the header & footer again; already-published static pages are
// re-rendered from saved content in the background (no AI, no credits).
// Returns { shell, rerenderingPages }.
export async function refreshSiteShell(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/site-shell/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to capture the header & footer');
  return data;
}

// Admin: capture headers & footers for every static/VPS project, then
// re-render their published static pages. Returns the job { running, report }.
export async function startCaptureAllShells() {
  const res = await fetch(`${API_BASE}/api/pseo/admin/site-shells/capture-all`, { method: 'POST', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to start');
  return data;
}

// Admin: re-render every published static page not yet on its site's current
// header & footer (saved content, no AI, no credits). Returns the job { running, report }.
export async function retryFailedShellPages() {
  const res = await fetch(`${API_BASE}/api/pseo/admin/site-shells/retry-failed`, { method: 'POST', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to start the retry');
  return data;
}

// Admin: check which public URL serves each GitHub connection's pages, one
// connection at a time. Returns the job { running, report }.
export async function checkAllPageUrls() {
  const res = await fetch(`${API_BASE}/api/pseo/admin/site-shells/check-urls`, { method: 'POST', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to start the URL checks');
  return data;
}

export async function fetchCaptureAllShells() {
  const res = await fetch(`${API_BASE}/api/pseo/admin/site-shells/capture-all`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load progress');
  return data;
}

export async function approveSiteShell(projectId, hash) {
  const res = await fetch(`${API_BASE}/api/pseo/site-shell/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, hash }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to approve');
  return data;
}

// Saves preferences (null = all defaults). Validated and capability-checked
// server-side; never starts generation.
export async function saveContentPreferences(projectId, contentPreferences) {
  const res = await fetch(`${API_BASE}/api/pseo/projects/${encodeURIComponent(projectId)}/content-preferences`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ contentPreferences }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to save content preferences');
  return data;
}

// Connects (or replaces) a project's publishing target for any supported
// method (github/vercel/vps/wordpress) — verifies before saving; the
// credential is never returned back to any client once saved.
export async function savePublishTarget({ projectId, method, config, token }) {
  const res = await fetch(`${API_BASE}/api/pseo/publish-targets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, method, config, token }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to connect');
  return data;
}

// Starts the server's check of which public URL serves a GitHub connection's
// pages; the result lands on the connection (config.urlCheck / urlPattern).
export async function checkPublishTargetUrl(id) {
  const res = await fetch(`${API_BASE}/api/pseo/publish-targets/${encodeURIComponent(id)}/check-url`, { method: 'POST', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to start the URL check');
  return data;
}

export async function deletePublishTarget(id) {
  const res = await fetch(`${API_BASE}/api/pseo/publish-targets/${id}`, { method: 'DELETE', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to disconnect');
  return data;
}

// The AI provider/model registry the setup screen's selector renders from —
// server/lib/aiProvider.js's AI_MODELS, never hardcoded here. `keyConfigured`
// is a real backend fact (whether that provider's API key env var is set),
// not a guess about remaining credits.
export async function fetchAiConfig() {
  const res = await fetch(`${API_BASE}/api/pseo/ai-config`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load AI provider options');
  return data;
}

// Changes an existing project's AI provider/model after creation (e.g.
// switching back to Claude once Anthropic credits are restored). Takes
// effect on the next generation call for this project — nothing to
// re-trigger.
export async function updateProjectAiConfig(projectId, { aiProvider, aiModel }) {
  const res = await fetch(`${API_BASE}/api/pseo/projects/${projectId}/ai-config`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ aiProvider, aiModel }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to update AI provider');
  return data;
}

// THE single "Analyze" action: verifies the connection, creates the
// external project, saves the encrypted publishing (source) target,
// optionally connects a SEPARATE hosting/deployment target
// (deploymentMethod: 'vercel'|'vps'|'wordpress' — collected in the same
// setup step, not a later screen, only supported when method='github'), and
// plans an initial batch of CANDIDATE keywords — either from `keywordInput`
// (optional free text, e.g. "lead generation for manufacturing in Pune") if
// given, or the existing automatic site+gap-analysis discovery if not.
// Does NOT start generation/publishing — nothing does until the caller
// reviews the returned candidates and calls finalizeKeywordsPseo() below
// (the mandatory keyword-review gate). Returns { project, publishTarget,
// deploymentTarget, plan, entries, inputAnalysis, warnings }; the caller
// navigates to the review screen seeded with `entries`.
export async function analyzeAndRunPseo({
  websiteUrl,
  companyName,
  method,
  config,
  token,
  pagesToGenerate,
  deploymentMethod,
  deploymentConfig,
  deploymentToken,
  keywordInput,
  aiSuggest,
  aiProvider,
  aiModel,
  resourcePageUrl,
  wordCountTarget,
}) {
  const res = await fetch(`${API_BASE}/api/pseo/analyze-and-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({
      websiteUrl,
      companyName: companyName || undefined,
      method,
      config,
      token,
      pagesToGenerate,
      deploymentMethod: deploymentMethod || undefined,
      deploymentConfig: deploymentMethod ? deploymentConfig : undefined,
      deploymentToken: deploymentMethod ? deploymentToken : undefined,
      keywordInput: keywordInput || undefined,
      // Typed keywords are used exactly as written unless this is ticked.
      aiSuggest: aiSuggest || undefined,
      aiProvider: aiProvider || undefined,
      aiModel: aiModel || undefined,
      // Resource-Based CTA feature, Phase 1 (optional — crawled once at
      // setup time server-side, see pseoRoutes.js's POST /analyze-and-run).
      // No CTA generation happens from this yet.
      resourcePageUrl: resourcePageUrl || undefined,
      // Word-count-selector feature — { min, max } or omitted entirely, in
      // which case the server falls back to its own existing default range
      // (see server/pseo/wordCountTarget.js/contentWriter.js).
      wordCountTarget: wordCountTarget || undefined,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to start');
  return data;
}

// All plans (+ their entries) for a project — the existing, unchanged
// GET /plans/:projectId route (server/pseo/pseoRoutes.js, shared with the
// older manual Content Plan flow). Used by PseoAgentReview.jsx as a
// refresh-safe fallback when it wasn't reached via router state (e.g. the
// user reloaded the review page) — the just-planned candidates are already
// real, persisted rows (generation_status='idle'), so they're always
// recoverable this way even without the in-memory navigation state.
export async function fetchPseoPlans(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/plans/${projectId}`, { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load content plan');
  return res.json();
}

// "Add Pages to Existing Project" (pages/PseoAgentAddPages.jsx): plans a new
// batch of CANDIDATE keywords for a project that already exists — the same
// POST /plans route the older manual Content Plan flow already used,
// extended (server/pseo/pseoRoutes.js) to accept an optional keywordInput
// (skips automatic gap-analysis discovery in favor of analyzing the given
// input, same as analyzeAndRunPseo's own keywordInput) and pagesToGenerate.
// Does NOT create a project, does NOT touch publishing configuration, and
// does NOT start generation — same mandatory-review-gate contract as
// analyzeAndRunPseo: the caller navigates to /projects/:id/review with the
// returned { plan, entries } before anything is generated or published.
export async function planNextPseoBatch({ projectId, keywordInput, pagesToGenerate, aiSuggest }) {
  const res = await fetch(`${API_BASE}/api/pseo/plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({
      projectId,
      keywordInput: keywordInput || undefined,
      pagesToGenerate,
      aiSuggest: aiSuggest || undefined,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to plan new pages');
  return data;
}

// Every page a publish actually completed for, across all of a project's
// plans — the existing GET /published-pages/:projectId route (extended,
// server/pseo/pseoRoutes.js, to filter on generation_status rather than the
// coarser status column so a 'committed'-but-unconfirmed page is included
// too, not silently dropped). Returns { pages, total }; each page's liveUrl
// is exactly what the backend has stored from its own live verification —
// never derived here.
export async function fetchPublishedPages(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/published-pages/${projectId}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load published pages');
  return data;
}

// Edits one candidate keyword's editable fields (keyword/topic/page_type)
// during the mandatory keyword-review stage — the existing, unchanged
// PATCH /entries/:id route (server/pseo/pseoRoutes.js, shared with the
// older manual Content Plan flow).
export async function updatePseoEntry(id, fields) {
  const res = await fetch(`${API_BASE}/api/pseo/entries/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify(fields),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to update keyword');
  return data;
}

// Adds ONE manually-typed candidate keyword during the mandatory
// keyword-review stage (the review screen's "+ Add Keyword") — no Claude
// call, a plain insert. Returns the new entry row.
export async function addPseoEntry({ projectId, planId, keyword, topic }) {
  const res = await fetch(`${API_BASE}/api/pseo/entries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, planId, keyword, topic: topic || undefined }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to add keyword');
  return data;
}

// Removes a candidate keyword during the mandatory keyword-review stage
// (the review screen's "Remove"). Only allowed while the entry hasn't
// started generating/publishing yet.
export async function removePseoEntry(entryId) {
  const res = await fetch(`${API_BASE}/api/pseo/entries/${entryId}`, { method: 'DELETE', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to remove keyword');
  return data;
}

// THE mandatory keyword-review gate's finish line — the ONLY thing that
// actually starts page generation/publishing. `entryIds` is the user's
// final, explicit selection after reviewing/editing/adding/removing
// candidates; every candidate belonging to the plan that isn't in this list
// is discarded. Fire-and-forget, same shape as the old analyze-and-run
// auto-start — the caller navigates to the run/progress view
// (/projects/:id) and polls fetchAutoRunStatus() below. Returns
// { started, kept, discarded } or throws.
// "Automated pages" (server/pseo/bulkRoutes.js). prepareBulkKeywords()
// starts a background job (file parse, or AI keyword research when no file)
// and returns { jobId }; poll getBulkPrepareJob() until status is 'done' or
// 'failed'. startBulkPages() saves the reviewed list and starts generation.
// contentType: the chosen content type id (GET /bulk/content-types), or none.
export async function prepareBulkKeywords({ projectId, file, count, contentType }) {
  const form = new FormData();
  form.append('projectId', projectId);
  if (file) form.append('file', file);
  if (count) form.append('count', String(count));
  if (contentType) form.append('contentType', contentType);
  const res = await fetch(`${API_BASE}/api/pseo/bulk/prepare`, { method: 'POST', headers: await authHeaders(), body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not read keywords');
  return data;
}

// The "Automated pages" content types: [{ id, label, shortDescription }], Mixed last.
export async function fetchContentTypes() {
  const res = await fetch(`${API_BASE}/api/pseo/bulk/content-types`, { headers: await authHeaders() });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not load content types');
  return data.types || [];
}

export async function getBulkPrepareJob(jobId) {
  const res = await fetch(`${API_BASE}/api/pseo/bulk/prepare/${encodeURIComponent(jobId)}`, { headers: await authHeaders() });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not check keyword progress');
  return data;
}

export async function startBulkPages({ projectId, keywords }) {
  const res = await fetch(`${API_BASE}/api/pseo/bulk/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, keywords }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not start generating pages');
  return data;
}

// Daily drip (server/pseo/dripCampaigns.js): the reviewed keyword list is
// published `pagesPerDay` at a time, once a day at `publishHour` (0-23,
// local to `timezone`), until it runs out.
export async function startDripCampaign({ projectId, keywords, pagesPerDay, publishHour, timezone, startNow }) {
  const res = await fetch(`${API_BASE}/api/pseo/bulk/drip/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, keywords, pagesPerDay, publishHour, timezone, startNow }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not start the daily campaign');
  return data;
}

// → { campaigns: [summary], schedulerOn }
export async function fetchDripCampaigns(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/bulk/drip/project/${encodeURIComponent(projectId)}`, { headers: await authHeaders() });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not load the daily campaign');
  return data;
}

// action: 'pause' | 'resume' | 'cancel' | 'run-now' → { ok, campaign }
export async function dripCampaignAction(campaignId, action) {
  const res = await fetch(`${API_BASE}/api/pseo/bulk/drip/${encodeURIComponent(campaignId)}/${action}`, { method: 'POST', headers: await authHeaders() });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not update the daily campaign');
  return data;
}

export async function updateDripCampaign(campaignId, fields) {
  const res = await fetch(`${API_BASE}/api/pseo/bulk/drip/${encodeURIComponent(campaignId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify(fields),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not update the daily campaign');
  return data;
}

export async function finalizeKeywordsPseo({ projectId, planId, entryIds }) {
  const res = await fetch(`${API_BASE}/api/pseo/finalize-keywords`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, planId, entryIds }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to finalize keywords');
  return data;
}

// Loads one entry's already-generated content for editing (server/pseo/
// pseoRoutes.js's GET /entry-content/:entryId). 400s if the entry hasn't
// been published/generated yet.
export async function fetchEntryContent(entryId) {
  const res = await fetch(`${API_BASE}/api/pseo/entry-content/${entryId}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load page content');
  return data;
}

// Saves an edited content object back onto the entry — a plain draft save,
// never auto-publishes. Returns { ok, content }.
export async function saveEntryContent(entryId, content) {
  const res = await fetch(`${API_BASE}/api/pseo/entry-content/${entryId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ content }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to save changes');
  return data;
}

// Regenerates ONE piece of already-written content (sectionId: "answerFirst",
// "cta", "section:<index>", or "faq:<index>") via one AI call. Returns the
// FULL, already-merged content object under `content` — replace local state
// with it wholesale rather than splicing the piece back in by hand.
export async function regenerateEntrySection({ entryId, sectionId, instruction }) {
  const res = await fetch(`${API_BASE}/api/pseo/regenerate-section`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ entryId, sectionId, instruction }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to regenerate');
  return data;
}

// Deletes a project and everything under it (server/routes/projects.js).
export async function deleteProject(projectId) {
  const res = await fetch(`${API_BASE}/api/projects/${projectId}`, { method: 'DELETE', headers: await authHeaders() });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Failed to delete project');
  return data;
}

// Polled by pages/PseoAgentRun.jsx to drive the sequential-progress UI.
// Returns { project, publishTarget, plan, entries, running }.
export async function fetchAutoRunStatus(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/auto-run-status/${projectId}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load progress');
  return data;
}

// Requests a cooperative stop of whatever's currently running for this
// project — a tracked sequential run, or a single ad-hoc publish/rerender
// call (server/pseo/pseoRoutes.js's POST /stop-run). Returns immediately;
// the actual 'stopped' status lands on the next poll (fetchAutoRunStatus)
// once the in-flight work reaches its next cooperative checkpoint.
export async function stopPseoRun(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/stop-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to stop');
  return data;
}

// "Check live again": re-runs only the live check for a published page that
// was not confirmed live. No regenerate, no re-publish, no credits.
// Returns { live, liveUrl?, detail? }.
export async function recheckPseoEntryLive(entryId) {
  const res = await fetch(`${API_BASE}/api/pseo/recheck-live`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ entryId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to check the page');
  return data;
}

// Continues a sequential run that was INTERRUPTED (most commonly a server
// restart mid-run — a single page's own failure never stops a run, so this
// is only ever needed after the whole process was interrupted). Never
// regenerates a page that already reached 'live', and reuses already-saved
// content for one that only failed at the publish step
// (server/pseo/autoRunner.js's resumeAutoRun()). Fire-and-forget, same shape
// as the run started by analyzeAndRunPseo() — the caller keeps polling
// fetchAutoRunStatus() as before. Returns { started: true } or throws.
export async function resumeAutoRunPseo(projectId) {
  const res = await fetch(`${API_BASE}/api/pseo/resume-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to resume the run');
  return data;
}

// The OPTIONAL preview action — renders an entry's already-generated content
// as a self-contained HTML document. Never generates or publishes anything;
// 400s with a clear message if the page hasn't been generated yet.
export async function fetchPseoPreview(entryId) {
  const res = await fetch(`${API_BASE}/api/pseo/preview/${entryId}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Preview is not available yet');
  return data;
}

// ---- Credits (server/routes/credits.js) ----
async function creditsRequest(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API_BASE}/api/credits${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(await authHeaders()) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Credits request failed');
  return data;
}

// { balance, reserved, available, isInternal, mode, isCreditAdmin }
export const fetchCredits = () => creditsRequest('/me');
// { history: [{ type, credits, balanceAfter, keyword, reason, breakdown, at }] }
export const fetchCreditHistory = () => creditsRequest('/history');
// { perPage, breakdown, pages, total, available, isInternal, mode }
export const estimateCredits = (projectId, { contentPreferences, pages } = {}) =>
  creditsRequest('/estimate', { method: 'POST', body: { projectId, contentPreferences, pages } });
export const fetchCreditSettings = () => creditsRequest('/admin/settings');
export const saveCreditSettings = (settings) => creditsRequest('/admin/settings', { method: 'PUT', body: settings });
export const fetchCreditAccounts = () => creditsRequest('/admin/accounts');
export const grantCredits = ({ userId, credits, reason }) => creditsRequest('/admin/grant', { method: 'POST', body: { userId, credits, reason } });
