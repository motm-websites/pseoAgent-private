import { supabase } from '../lib/supabase.js';
import { withPageUsage } from '../lib/aiUsage.js';
import { toPublishedPages, selectRelatedPages, staleLinkMap, repairPublishedLinks } from './relatedPages.js';
import { readSiteProfile } from './readSite.js';
import { researchCompetitors, searchReferenceCandidates } from './competitorResearch.js';
import { buildCitableSources, selectTopReferences, referenceSearchQueries, MAX_REFERENCES } from './sourceClassifier.js';
import { planPage } from './pagePlanner.js';
import { writePageContent, resolveContactDestination } from './contentWriter.js';
import { renderPageTsx } from './renderPage.js';
import { publishPage } from './publishPage.js';
import { extractKnowledgeBase } from './knowledgeExtraction.js';
import { mergeAndDedupeResearch } from './contentMergeDedupe.js';
import { validatePage } from './seoValidation.js';
import { getVerifiedSourceTarget, getVerifiedDeploymentTarget, getVerifiedPublishTargets, pickSourceTarget, publishViaTarget } from './publishTargets.js';
import { deriveExpectedLiveUrl, verifyPageLive, verifyPageRemoved } from './liveCheck.js';
import { isStopRequested } from './runCancellation.js';
import { resolveWordCountTarget } from './wordCountTarget.js';
import { resolveImageCount, readContentPreferences } from './contentPreferences.js';
import { generatePageImages } from './pageImages.js';
import { chargePageGeneration, chargeAddedParts } from '../billing/creditCharge.js';
import { generateInteractiveCta } from './interactiveCta.js';
import { resolvePresentation, isDefaultPresentation } from './pageLayout.js';
import { analyzePreviousPage, buildRegenerationRevisionNotes } from './regenerateAnalysis.js';
import { removePageFromRepo } from './publishPage.js';
import { removePageFromGithubTarget, publishStaticBatchToGithub } from './publishers/githubTargetPublisher.js';
import { deleteFromVpsTarget } from './publishers/vpsAdapter.js';
import { deleteFromS3Target } from './publishers/s3Adapter.js';
import { deleteFromWordpressTarget } from './publishers/wordpressAdapter.js';
import { collectPageStats, statsStep, statsToReuse } from './pageStats.js';
import { buildChartSpecs } from './statCharts.js';
import { resolveSourceDeployPath, publishPlan } from './deployPath.js';
import { updateEntryFields } from './liveRecheck.js';
import { describeSiteDeploy } from './siteDeployRun.js';
import { ensureSiteShell, projectUsesShell, shellStampFor } from './siteShell.js';
import { choosePublishTarget, hasCredentials, isSourceTarget } from './targetChoice.js';
import { NOT_SERVING_MESSAGE, runUrlCheck, isUnservedStaticFile } from './urlProbe.js';
import { autoFixContent } from './contentAutoFix.js';
import { enrichEntryWithNotes } from './bulkEntryNotes.js';
import { getContentType, pageContentType } from './contentTypes.js';

// Factored out of pseoRoutes.js once a THIRD caller needed it (the scheduler,
// server/pseo/scheduler.js) alongside POST /publish and POST /publish-batch —
// per CLAUDE.md §10's "own file only if shared across multiple files" rule.
// Everything below is unchanged from its original pseoRoutes.js form, just
// relocated.

// Loads company_data the same way every route that needs it already did
// (pulled from the project's most recent generation). Exported once the page
// editor's POST /regenerate-section (pseoRoutes.js) needed it too, alongside
// getContentForEntry() below — same §10 "export once shared" rule.
export async function loadCompanyData(projectId) {
  const { data: latestGeneration } = await supabase
    .from('lpb_generations')
    .select('company_data')
    .eq('project_id', projectId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return latestGeneration?.company_data || null;
}

// The core of an earlier task: steps 3 (planPage) and 4 (writePageContent)
// are the expensive ones (Claude calls, plus step 2's SerpAPI call) —
// previously every render/publish re-ran them from scratch, even when only
// iterating on template styling with content that hadn't changed at all. If
// the entry already has saved generated_content (lpb_pseo_entries.
// generated_content/page_blueprint — CLAUDE.md §14) and the caller didn't
// explicitly ask to regenerate, this reuses it: zero Claude calls, zero
// SerpAPI calls. Otherwise it runs the full steps 1→4 chain and PERSISTS the
// result onto the entry row so the NEXT render/publish can reuse it.
// siteProfile (step 1) is always read fresh either way — it's cheap (no
// Claude/SerpAPI) and renderPageTsx/publishPage both need an up-to-date
// blogStructure/theme-token snapshot regardless of whether the written
// content itself is being reused. `logTag` lets each caller's log lines read
// naturally under its own existing tag rather than a generic new one.
// `revisionNotes` (optional array of strings) — only ever passed by
// publishEntry()'s hard validation gate below, when a previous attempt's
// content failed validation and `regenerate` is being forced true for a
// second attempt. Threaded into both planPage() and writePageContent() so
// the forced re-plan/re-write actually addresses what failed. Never passed
// on a normal first attempt or the free cached-content path.
// Built once from the project row already in scope everywhere this function
// is called (routes, autoRunner.js, scheduler.js all load `project` via
// `select('*')`, which already includes ai_provider/ai_model) — this is the
// ONE place downstream AI stages (Knowledge Extraction, Page Planning,
// Content Writing) resolve their provider/model from, so every caller of
// getContentForEntry() gets project-level AI selection for free with no
// changes of its own. null/null (a project with no explicit selection saved)
// is passed straight through — aiProvider.js's generateText() falls back to
// its own env-based default in that case, exactly as it always has.
// Exported since several route handlers (pseoRoutes.js's POST /plans,
// /plan-page, /regenerate-section, /analyze-and-run) and autoRunner.js's
// runFreshAutoRun() all need this exact same shape too, ahead of calling
// generatePlan()/planPage()/regeneratePiece() directly rather than through
// getContentForEntry() — one shared definition, never duplicated per file.
export function buildAiConfig(project) {
  return { provider: project?.ai_provider || null, model: project?.ai_model || null };
}

// `shouldStop` (optional) — defaults to reading the project-scoped
// cooperative-cancellation flag (runCancellation.js) rather than requiring
// every caller to pass one in explicitly, since `project` is already in
// scope everywhere this function is called. Threaded into writePageContent()
// below so a Stop clicked mid-generation can actually interrupt the
// section/FAQ writing loops between AI calls, not just at this function's
// own entry/exit.
// `entry.word_count_target` (optional, word-count-selector feature) is
// resolved exactly ONCE here (wordCountTarget.js's resolveWordCountTarget())
// and returned alongside every other result field — publishEntry()'s own
// validation-gate loop reuses this SAME resolved value rather than
// re-resolving it a second time, so a corrupted/edge-case stored value can
// never be interpreted two different ways within one publish attempt.
// `reuseStats` (optional): verified stats from an earlier attempt of this same
// page (publishEntry()'s quality retry), used instead of searching again.
// `undefined` = research normally; `null` = no stats; an array = use it.
export async function getContentForEntry({ project, entry: givenEntry, regenerate, logTag, revisionNotes, shouldStop = () => isStopRequested(project.id), creditKey = null, chargeCredits = true, reuseStats }) {
  // A Mixed page from an "Automated pages" file: the AI picks its content
  // type in the planning-notes call (bulkEntryNotes.js) BEFORE the page is
  // sized, charged and planned. Every other page: unchanged.
  const entry =
    getContentType(givenEntry?.content_type)?.id === 'mixed' && (regenerate || !givenEntry.generated_content)
      ? await enrichEntryWithNotes({ project, entry: givenEntry, companyData: await loadCompanyData(project.id), logTag })
      : givenEntry;
  // The page's content type (contentTypes.js); null = made as before.
  const contentType = pageContentType(entry?.content_type);
  // GEO pages get verified stats even when the project's stats option is
  // off (still needs the server switch and OpenAI), charged like any stats.
  const typedProject = contentType?.id === 'geo' ? withStatsOn(project) : project;
  if (contentType) console.log(`${logTag} content type — entryId=${entry.id} type=${contentType.id}`);
  const aiConfig = buildAiConfig(project);
  const siteProfile = await readSiteProfile(project);
  // The site's own published PSEO pages: extra internal-link targets for the
  // planner/writer/validator (relatedPages.js linkablePages()) and the source
  // of the "Related pages" section. A plain Supabase read, no AI.
  const published = await loadPublishedPagesForLinking(project.id, entry.id);
  siteProfile.publishedPages = published.pages;
  const wordCountTarget = resolveWordCountTarget(effectiveWordCountTarget(entry, project));

  const imageCount = resolveImageCount(project);
  console.log(`${logTag} image configuration — ${imageCount === null ? 'default (no images)' : imageCount === 0 ? 'none' : `${imageCount} image(s)`}`);

  if (!regenerate && entry.generated_content) {
    console.log(`${logTag} using saved content (no Claude calls) — entryId=${entry.id}`);
    // A plain, cheap Supabase read (no Claude) — added so the SEO Validation
    // stage (seoValidation.js) still has a real factual-claims corpus to
    // check against even on this free/cached fast path, not just when
    // content is freshly regenerated below. `knowledgeBase` (the typed
    // object) is NOT recomputed here — that would mean a Claude call on
    // what's meant to be a free, cached path — so it's null in this branch;
    // seoValidation.js's entity-level checks that depend on it simply don't
    // run, same "where applicable" degradation as everywhere else.
    const companyData = await loadCompanyData(project.id);
    // Content saved before the live-URL fix may link to a page's repo path
    // (e.g. /pseo-pages/<slug>.html) instead of its public path: repair it.
    const savedContent = withRelatedPages(repairPublishedLinks(entry.generated_content, published.staleLinks), entry, siteProfile);
    const withImages = await reconcileSavedImages({ project, entry, content: savedContent, imageCount, aiConfig, companyData, logTag });
    const content = await reconcileSavedInteractiveCta({ project, entry, content: withImages, siteProfile, aiConfig, companyData, logTag });
    return {
      siteProfile,
      blueprint: entry.page_blueprint,
      content,
      usedSavedContent: true,
      companyDataText: companyData,
      knowledgeBase: null,
      wordCountTarget,
    };
  }

  console.log(
    `${logTag} regenerating — entryId=${entry.id} regenerate=${Boolean(regenerate)} hadSavedContent=${Boolean(entry.generated_content)}`
  );
  // Credits (server/billing/creditCharge.js): held before the AI work starts,
  // used when the content is saved (only the parts actually delivered), and
  // returned if generation fails or the run is stopped. `chargeCredits` is
  // false for publishEntry()'s automatic quality-check rewrite — the page was
  // already charged for this content. Re-publishing saved content (the
  // branch above) never comes through here, so it is always free.
  // Every AI call made for this page is tallied and logged as one
  // "[pseo-ai] page cost" line (lib/aiUsage.js) — observation only.
  const generateFresh = () => withPageUsage(`entryId=${entry.id} keyword="${entry.keyword}"`, generateFreshUntracked);
  const generateFreshUntracked = async () => {
    const companyData = await loadCompanyData(project.id);

    // --- Knowledge Extraction stage (additive, CLAUDE.md §14) ---
    // Runs after the site is read (siteProfile, above) and before competitor
    // research (below): turns the plain companyData string into a validated
    // structured Knowledge Base object. The merge back into a companyData
    // STRING happens in the Content Merge & Dedupe stage below (which also
    // needs the raw Knowledge Base to dedupe competitor research against), so
    // that merge only ever happens once. Wrapped in its own try/catch as a
    // second safety net on top of extractKnowledgeBase()'s own "never throws"
    // design: a bug in this new stage must never break an existing, working
    // publish.
    // scrapedText: siteProfile.externalContentText is only ever set by
    // readSite.js's external-website branch (CLAUDE.md §14) — for a normal
    // LPB project's siteProfile this key simply doesn't exist, so this
    // evaluates to `undefined`, functionally identical to the `null` this line
    // hardcoded before external-project support existed. Zero behavior change
    // for the existing GitHub-based path.
    let knowledgeBase = null;
    try {
      knowledgeBase = await extractKnowledgeBase({ companyData, scrapedText: siteProfile.externalContentText, siteProfile, aiConfig });
    } catch (err) {
      console.error(`${logTag} Knowledge Extraction failed unexpectedly — continuing without a Knowledge Base:`, err);
    }

    const rawCompetitorInsights = await researchCompetitors(entry.keyword);

    // --- Content Merge & Dedupe stage (additive, CLAUDE.md §14) ---
    // Combines the Knowledge Base + Competitor Research into the exact shapes
    // planPage()/writePageContent() below already accept (a companyData
    // STRING, a competitorInsights OBJECT with the same field names
    // researchCompetitors() already produces) — see contentMergeDedupe.js.
    // Deterministic, no Claude call. Never throws; degrades to the KB-merged
    // companyData string with competitor insights left unmodified on any
    // internal error.
    const { companyDataText, competitorInsights } = mergeAndDedupeResearch({
      companyData,
      knowledgeBase,
      competitorInsights: rawCompetitorInsights,
    });

    // Resource-Based CTA feature, Phase 2. `project.resource_map` is Phase
    // 1's already-crawled, already-stored resource list — read straight off
    // the project row already in scope here, never re-crawled or
    // re-extracted. Undefined for any project created before Phase 1 existed,
    // which both planPage()/writePageContent() already treat as "no resources
    // available" (formatAvailableResources()/buildValidResourceUrlSet()
    // degrade gracefully), so this is a no-op for every pre-existing project.
    // Stats research (pageStats.js, off unless PSEO_STATS_ENABLED=true) runs
    // BEFORE planning so the outline can assign each verified stat to a
    // section. It never throws, so it can't fail the page.
    const stats = await statsStep({ reuseStats, collect: () => collectPageStats({ project: typedProject, entry, aiConfig, competitorInsights: rawCompetitorInsights, logTag }) });
    // Keywords from "Automated pages" (a file or keyword research) have no
    // planner topic / page type / SEO-GEO-AEO notes, which "Create new
    // pages" keywords get from the planner. Add them before planning so
    // every page is planned from the same input (bulkEntryNotes.js). A no-op
    // for entries that already have notes; never throws.
    const plannedEntry = await enrichEntryWithNotes({ project, entry, companyData: typeof companyData === 'string' ? companyData : companyData ? JSON.stringify(companyData) : null, logTag });
    const blueprint = await planPage({ entry: plannedEntry, companyData: companyDataText, siteProfile, competitorInsights, revisionNotes, aiConfig, resourceMap: project.resource_map, wordCountTarget, stats });
    // cacheKey: every writing call of this page shares one prompt prefix, so
    // OpenAI's prompt cache is routed to the same place for all of them.
    const writerAiConfig = { ...aiConfig, cacheKey: `pseo-entry-${entry.id}` };
    const content = await writePageContent({ blueprint, companyData: companyDataText, siteProfile, revisionNotes, aiConfig: writerAiConfig, shouldStop, resourceMap: project.resource_map, wordCountTarget, stats });
    // Read by the renderers (FAQPage schema in the WordPress body for AEO and glossary).
    if (contentType) content.contentType = contentType.id;
    content.relatedPages = selectRelatedPages({ keyword: entry.keyword, title: blueprint?.metaTitle, publishedPages: siteProfile.publishedPages });
    if (Array.isArray(stats)) {
      content.stats = stats;
      // Chart SPECS only (which stats, where) — drawn from content.stats at publish time.
      content.charts = buildChartSpecs({ stats, sections: content.sections });
    }

    // "References & industry sources": only allowlisted neutral sources from
    // real search results, saved with the content so re-render/re-publish
    // reuse them. Never fails generation — an error just means no section.
    try {
      const candidates = [
        ...(rawCompetitorInsights?.topOrganic || []),
        ...(await searchReferenceCandidates(referenceSearchQueries(entry.keyword))),
      ];
      content.references = selectTopReferences(buildCitableSources(candidates, { logTag }), MAX_REFERENCES, entry.keyword);
      console.log(`${logTag} references — candidates=${candidates.length} kept=${content.references.length}`);
    } catch (err) {
      console.error(`${logTag} reference collection failed — continuing without references:`, err);
      content.references = [];
    }

    // Page images — only when the project explicitly asks for them; runs
    // after the article exists. Never fails generation (pageImages.js).
    if (imageCount > 0) {
      const { images, imageGeneration } = await generatePageImages({ project, entry, content, aiConfig, count: imageCount, companyContext: imageCompanyContext(companyDataText), logTag });
      content.images = images;
      content.imageGeneration = imageGeneration;
    }

    // Interactive AI CTA — only when explicitly chosen; questions use only the
    // verified company context and real site pages (interactiveCta.js).
    if (readContentPreferences(project)?.cta?.mode === 'interactive' && content.cta) {
      content.cta.interactive = await generateInteractiveCta({ entry, content, siteProfile, companyContext: companyDataText, aiConfig, logTag });
    }

    const { error: saveError } = await supabase
      .from('lpb_pseo_entries')
      .update({ page_blueprint: blueprint, generated_content: content, last_edited_at: new Date().toISOString() })
      .eq('id', entry.id);
    if (saveError) {
      // The content was generated successfully — a Supabase write failure here
      // is a bookkeeping problem (the next render/publish will just regenerate
      // again), not a reason to fail this request, so it's logged, not thrown.
      console.error(`${logTag} Supabase save of generated_content/page_blueprint failed:`, saveError);
    } else {
      console.log(`${logTag} saved generated_content/page_blueprint — entryId=${entry.id}`);
    }

    return { siteProfile, blueprint, content, usedSavedContent: false, companyDataText, knowledgeBase, wordCountTarget };
  };
  if (!chargeCredits) return generateFresh();
  return chargePageGeneration({
    project: typedProject,
    entry,
    creditKey,
    operation: regenerate && entry.generated_content ? 'regenerate' : 'page',
    logTag,
    contentOf: (result) => result.content,
    generate: generateFresh,
  });
}

// Word count: the page's own value (set at planning/review time) wins;
// otherwise the project's saved content preference; otherwise the default.
// Both go through the same wordCountTarget.js resolution.
// Then the page's content type range (contentTypes.js), if it has one.
export function effectiveWordCountTarget(entry, project) {
  return entry?.word_count_target ?? readContentPreferences(project)?.wordCountTarget ?? pageContentType(entry?.content_type)?.wordRange ?? null;
}

// The project as GEO pages see it: "Data-backed statistics" on.
export function withStatsOn(project) {
  return { ...project, content_preferences: { ...(readContentPreferences(project) || {}), stats: true } };
}

// Saved-content path: an explicitly requested interactive CTA that this
// page doesn't have yet is generated once and saved (re-render never comes
// through here). No setting / standard → content untouched.
async function reconcileSavedInteractiveCta({ project, entry, content, siteProfile, aiConfig, companyData, logTag }) {
  if (readContentPreferences(project)?.cta?.mode !== 'interactive' || !content?.cta || content.cta.interactive !== undefined) return content;
  // Only the added interactive CTA is charged (creditCharge.js).
  const next = await chargeAddedParts({
    project,
    entry,
    added: { interactive_cta: true },
    logTag,
    generate: async () => {
      const interactive = await generateInteractiveCta({ entry, content, siteProfile, companyContext: companyData, aiConfig, logTag });
      return { ...content, cta: { ...content.cta, interactive } };
    },
  });
  const { error } = await supabase.from('lpb_pseo_entries').update({ generated_content: next }).eq('id', entry.id);
  if (error) console.error(`${logTag} saving interactive CTA failed:`, error);
  return next;
}

// Applies the resolved contact destination to a COPY of the content (never
// saved): the CTA button and every interactive answer use the same verified
// contact page. No interest/answer value is appended — no destination form
// has a verified mechanism for consuming one. Unverified → path null, so
// renderers show the CTA text without a link and resolvePresentation()
// drops the floating/interactive variants (they need a destination).
export function withContactDestination(content, destination) {
  if (!content?.cta) return content;
  const path = destination?.verified ? destination.path : null;
  // actionLabel: the site's own button wording, only for a sign-up
  // destination (e.g. "Get started"); null keeps each renderer's default.
  const cta = { ...content.cta, primaryActionPath: path, destinationVerified: Boolean(path), actionLabel: path ? destination?.label || null : null };
  if (Array.isArray(cta.interactive?.questions)) {
    cta.interactive = {
      ...cta.interactive,
      questions: cta.interactive.questions.map((q) => ({ ...q, choices: (q.choices || []).map((c) => ({ ...c, path })) })),
    };
  }
  return { ...content, cta };
}

function imageCompanyContext(companyData) {
  return String(companyData || '').replace(/\s+/g, ' ').trim().slice(0, 400) || null;
}

// Saved-content path (publish / Retry Page — never /rerender, which doesn't
// come through here): brings the saved images in line with an EXPLICIT
// project image setting. Fills images that are missing (also the retry path
// after a failed/partial generation) and drops extras when the count was
// lowered. Default (no setting) → saved content untouched. Saved back to
// generated_content so re-render shows exactly what was published.
async function reconcileSavedImages({ project, entry, content, imageCount, aiConfig, companyData, logTag }) {
  if (imageCount === null || !content) return content;
  const existing = Array.isArray(content.images) ? content.images : [];
  if (existing.length === imageCount && (imageCount === 0 || content.imageGeneration?.status === 'complete' || !content.imageGeneration)) return content;
  let next;
  if (existing.length > imageCount) {
    console.log(`${logTag} image count lowered to ${imageCount} — keeping ${imageCount} of ${existing.length} saved image(s)`);
    next = { ...content, images: existing.slice(0, imageCount), imageGeneration: { ...(content.imageGeneration || {}), requested: imageCount, generated: imageCount, status: 'complete', updatedAt: new Date().toISOString() } };
  } else {
    console.log(`${logTag} saved content has ${existing.length} of ${imageCount} image(s) — generating the missing one(s)`);
    // Only the added images are charged (creditCharge.js caps billed images).
    next = await chargeAddedParts({
      project,
      entry,
      added: { images: Math.max(0, Math.min(imageCount, 2) - Math.min(existing.length, 2)), existingImages: existing.length },
      logTag,
      generate: async () => {
        const { images, imageGeneration } = await generatePageImages({ project, entry, content, aiConfig, count: imageCount, companyContext: imageCompanyContext(companyData), existing, logTag });
        return { ...content, images, imageGeneration };
      },
    });
  }
  const { error } = await supabase.from('lpb_pseo_entries').update({ generated_content: next }).eq('id', entry.id);
  if (error) console.error(`${logTag} saving reconciled images failed:`, error);
  return next;
}

// Published pages of this project (except this entry) as internal-link
// targets, newest first, plus the repo-path → live-path map used to repair
// older saved links. Never throws: a failed read means no extra targets.
async function loadPublishedPagesForLinking(projectId, excludeEntryId) {
  try {
    const { data, error } = await supabase
      .from('lpb_pseo_entries')
      .select('id, keyword, page_path, live_url, published_at, title:generated_content->meta->>title')
      .eq('project_id', projectId)
      .eq('status', 'published')
      .order('published_at', { ascending: false, nullsFirst: false })
      .limit(200);
    if (error) throw error;
    return { pages: toPublishedPages(data, excludeEntryId), staleLinks: staleLinkMap(data) };
  } catch (err) {
    console.error('[pseo:related-pages] loading published pages failed — continuing without them:', err?.message || err);
    return { pages: [], staleLinks: new Map() };
  }
}

// Saved content made before the Related pages section existed gets one at
// publish time (in memory, from the same published-pages list); content that
// already has the field is left exactly as saved.
function withRelatedPages(content, entry, siteProfile) {
  if (!content || content.relatedPages !== undefined) return content;
  return { ...content, relatedPages: selectRelatedPages({ keyword: entry.keyword, title: content.meta?.title, publishedPages: siteProfile.publishedPages }) };
}

// Fetches every OTHER published/scheduled entry for this project, shaped for
// validatePage()'s duplicate-check (seoValidation.js) — a plain Supabase
// read, kept here rather than in seoValidation.js so that module stays a
// pure function with no Supabase dependency, same separation-of-concerns
// convention as every other PSEO stage (readSiteProfile()/
// researchCompetitors() are called by this orchestrating layer, not by
// sibling logic modules). Never throws — a failed read degrades to an empty
// list (duplicate-checking simply has nothing to compare against that run),
// same graceful-degradation convention as every other PSEO read in this file.
async function fetchExistingPublishedPages(projectId, excludeEntryId) {
  const { data, error } = await supabase
    .from('lpb_pseo_entries')
    .select('id, keyword, generated_content')
    .eq('project_id', projectId)
    .in('status', ['published', 'scheduled']);
  if (error) {
    console.error('[pseo:seo-validation] Supabase select of existing published pages failed:', error);
    return [];
  }
  return (data || [])
    .filter((e) => e.id !== excludeEntryId)
    .map((e) => ({
      id: e.id,
      keyword: e.keyword,
      title: e.generated_content?.meta?.title || null,
      leadText: e.generated_content?.answerFirst || null,
      headings: Array.isArray(e.generated_content?.sections) ? e.generated_content.sections.map((s) => s.heading).filter(Boolean) : [],
      // FAQ questions only (never answers) — enough for seoValidation.js's
      // cross-page FAQ-uniqueness check (validateFaqUniqueness()), without
      // pulling full answer HTML across every published page on every
      // single-page validation call.
      faq: Array.isArray(e.generated_content?.faq) ? e.generated_content.faq.map((f) => ({ question: f?.question })).filter((f) => f.question) : [],
    }));
}

// Commits a page to a verified external publishing target AND independently
// confirms it's actually live before ever calling it "published" (CLAUDE.md
// §16's deployment requirement: "The GitHub commit is NOT considered
// deployment success"). Shared by publishEntry() below and POST /rerender
// (pseoRoutes.js) — the fix for the real bug where /rerender used to call
// publishPage() directly and crash on external projects (no github_repo) —
// so both paths get the exact same commit -> live-check -> bookkeeping
// sequence, never two hand-copied versions of it.
//
// The live-check itself never fails the caller — a commit that lands but
// never becomes reachable within the timeout is a normal, expected outcome
// for an unconfigured/slow host, not an error (this codebase has no
// visibility into an arbitrary connected repo's own CI/CD, see
// liveCheck.js's own module comment). Only on a CONFIRMED live response are
// `status`/`live_url`/`page_path`/`published_at`/`verified_at` written —
// otherwise those columns are left exactly as they were, so a manual caller
// (POST /publish, the editor's "Publish changes") never sees an entry
// silently flip to "published" without a real, independently-verified URL
// behind it.
//
// `generation_status`/`generation_error` ARE written here too (a change
// from this function's original design, which left them to the
// auto-runner's own state machine only) — a real gap found in practice:
// calling this function directly (a manual "Publish" click, POST /publish,
// POST /rerender) never goes through autoRunner.js at all, so those columns
// would otherwise never reflect a manual publish's real outcome. This is
// now the SINGLE place that decides live/committed for a target-based
// publish, for every caller — autoRunner.js no longer computes its own
// separate guess from `result.live`/`result.committed`, it just trusts what
// got written here (CLAUDE.md §16).
// Pure decision logic for "given a deploy/publish result and its
// independent live-check, what should be written to lpb_pseo_entries, and
// is this page actually LIVE?" — extracted specifically so this exact
// decision (the real "mark LIVE" logic, CLAUDE.md's Final Stage deployment
// integration, step 6) can be unit-tested without any network/Supabase I/O,
// matching this codebase's own established convention for testing
// route/orchestration logic (see pseoRoutes.test.js's
// deriveExternalProjectName() extraction — "what IS pulled out and tested
// directly is the one piece of logic with real, worth-pinning-down
// edge-case behavior"). verifyPageLive() itself is never re-implemented or
// duplicated here — this only decides what its RESULT means; `verify` is
// always that function's own return value, passed straight through.
export function decidePublishVerificationOutcome({ verify, expectedUrl, publishResult }) {
  const nowIso = new Date().toISOString();
  // Checked FIRST, ahead of the live/definitive/ambiguous outcomes below —
  // a user-requested stop mid-verification is never a failure and must never
  // be misreported as 'committed' (ambiguous timeout) just because
  // verify.live also happens to be false in this case.
  if (verify.stoppedByUser) {
    return {
      live: false,
      stopped: true,
      fields: { generation_status: 'stopped', generation_error: null, stopped_by_user: true, stopped_at_stage: 'verifying' },
    };
  }
  if (verify.live) {
    return {
      live: true,
      fields: {
        status: 'published',
        live_url: expectedUrl,
        page_path: publishResult.filePath || null,
        published_at: nowIso,
        verified_at: nowIso,
        generation_status: 'live',
        // A non-blocking issue the adapter reported (e.g. WordPress SEO
        // metadata not saved) — shown on the live entry; null otherwise.
        generation_error: publishResult.warning || null,
      },
    };
  }
  // A DEFINITIVE, non-retryable failure (liveCheck.js's classifyDefiniteFailure()
  // reproduced across 2 consecutive attempts — e.g. a real 404 or a
  // client-side-routed "not found" page) — distinct from the ambiguous
  // embedded-below fallback, which only ever means "ran out of retries,
  // inconclusive." Never auto-retried by a batch run (autoRunner.js's
  // SUCCESS_STATUSES) — the user must fix the underlying issue and click
  // Re-publish.
  if (verify.definitive) {
    const context = publishResult.message || `Publish via ${publishResult.provider || 'the connected target'} reported success`;
    return {
      live: false,
      fields: { generation_status: 'verification_failed', generation_error: `${context} — but live verification failed: ${verify.detail || 'unknown reason'}`, ...recheckFields(expectedUrl, nowIso) },
    };
  }
  const context = publishResult.message || `Publish via ${publishResult.provider || 'the connected target'} reported success`;
  const errMsg = `${context} — but live verification ${verify.timedOut ? 'timed out' : 'failed'} at ${expectedUrl || '(no URL)'}: ${verify.detail || 'unknown reason'}`;
  return { live: false, fields: { generation_status: 'committed', generation_error: errMsg, ...recheckFields(expectedUrl, nowIso) } };
}

// Never checked, or the last check couldn't reach the site / errored: check
// (again) before publishing, so a fixed address is picked up on its own.
export function needsUrlCheck(urlCheck) {
  return !urlCheck || urlCheck.status === 'unreachable' || urlCheck.status === 'error';
}

// A page committed to a connection whose folder the site doesn't serve.
export function notServingFields(target, expectedUrl, now = new Date()) {
  const check = target.config?.urlCheck || {};
  const served = (check.suggestions || []).map((s) => `${s.folder}/`).join(', ');
  const site = check.site ? ` at ${check.site}` : '';
  const detail = `${check.folder || 'this folder'}/ in ${target.config?.owner}/${target.config?.repo} is not served by the site${site}${served ? `; folders it does serve: ${served}` : ''}${check.site ? `. If ${check.site} is not the site built from this repository, the project's website address is wrong` : ''}`;
  return { generation_status: 'committed', generation_error: `Not deployed: ${NOT_SERVING_MESSAGE} (${detail})`, ...recheckFields(expectedUrl, now.toISOString()) };
}

// A page whose publish was stopped right after its commit (SCRUM-161).
export function stoppedAfterCommitFields(expectedUrl, now = new Date()) {
  return {
    generation_status: 'stopped',
    stopped_by_user: true,
    stopped_at_stage: 'publishing',
    generation_error: 'Stopped after the page was saved to GitHub: the live site was not updated. Click Re-publish to finish.',
    ...recheckFields(expectedUrl, now.toISOString()),
  };
}

// Saved on a published-but-not-live page so liveRecheck.js can check it again.
function recheckFields(expectedUrl, nowIso) {
  return { expected_url: expectedUrl || null, publish_attempted_at: nowIso };
}

// Decides the URL to live-check against, given an adapter's own publish
// result and which target method produced it. Extracted as a pure function
// (no network/Supabase I/O) so this exact decision can be unit-tested
// directly — same convention as decidePublishVerificationOutcome() below.
//
// deriveExpectedLiveUrl()'s source_url+filePath convention (liveCheck.js) is
// specific to the GitHub external-target publisher's own pseo-pages/<slug>.html
// file layout, where `filePath` IS itself a URL-shaped route. It must NEVER
// be applied to any other method's `filePath` — confirmed a real production
// bug for 'vps': that adapter's `filePath` is a server-side FILESYSTEM path
// (e.g. "/var/www/example-pseo/page.html"), and blindly concatenating it
// onto the site's domain produced a URL that could never resolve
// ("https://example.com/var/www/example-pseo/page.html"), guaranteeing an
// 8-minute live-check timeout on every single publish. Every non-github
// adapter (vps/vercel/wordpress) is now REQUIRED to report its own real
// public `url` directly (vpsAdapter.js's resolveVpsPublicUrl(), Vercel's own
// deployment URL, WordPress's real post permalink) — if it doesn't, there is
// no safe way to guess one, so the caller skips live-check entirely rather
// than checking a wrong URL (see the `else` branch below).
export function resolveExpectedLiveUrl({ publishResult, targetMethod, sourceUrl }) {
  if (publishResult?.url) return publishResult.url;
  if (targetMethod === 'github') return deriveExpectedLiveUrl(sourceUrl, publishResult?.filePath);
  return null;
}

// The commit worked but the site rebuild after it failed: the page is saved in
// the repo, so it is 'committed' with a "Not deployed" message (re-publish it
// later for free), and an auto-run carries on with the next page.
// expected_url/publish_attempted_at let liveRecheck.js check it again later.
export function deployFailedOutcome(deployed, expectedUrl = null, now = new Date()) {
  const message = `Not deployed: the page was committed to GitHub, but rebuilding the live site failed: ${deployed?.detail || 'unknown error'}`;
  return {
    fields: { generation_status: 'committed', generation_error: message, ...recheckFields(expectedUrl, now.toISOString()) },
    result: { message, committed: true, deployFailed: true, live: false, stopped: false, liveUrl: null, expectedUrl, verify: null },
  };
}

// True when our publish is only a commit and the live site is rebuilt by
// something else (the site's own GitHub Action, Vercel, Netlify, ...).
export function sitesBuildsItself(target, afterCommit) {
  return target?.method === 'github' && !afterCommit;
}

// A page the site has but doesn't show (publishResult.verificationFailed).
export function notShownFields(publishResult) {
  return { generation_status: 'verification_failed', generation_error: publishResult.message, expected_url: null };
}

// `afterCommit` (optional, deployPath.js deployAfterCommit()): rebuilds the
// live site after a successful commit, before the live check.
// `noDeployWarning` (optional): nothing we know of deploys this repo; used as
// the message prefix if the page isn't confirmed live (never on success).
export async function publishToVerifiedTarget({ target, project, entry, content, blueprint, siteProfile, logTag, shouldStop = () => isStopRequested(project.id), afterCommit = null, noDeployWarning = null }) {
  console.log(`${logTag} publishing via connected target — method=${target.method} projectId=${project.id}`);
  const publishResult = await publishViaTarget({ target, project, entry, content, blueprint, siteProfile });

  // Adapters added for "Final Stage: Deployment Integration"
  // (vercel/vps/wordpress, server/pseo/publishers/) never throw on a failed
  // deploy — they return { success: false, message }, same convention as
  // liveCheck.js/hostingDetection.js — unlike publishToGithubTarget(),
  // which still throws on a hard failure (unchanged, existing behavior: a
  // thrown error propagates straight out of this function exactly as
  // before). This is the one new gate: if the underlying deploy/commit
  // operation itself never succeeded, there is nothing to live-check —
  // polling a page that was never published would just waste the full
  // live-check timeout for no reason.
  const operationSucceeded = Boolean(publishResult.ok ?? publishResult.success);
  // The site has the page but doesn't show it (a page builder or a page cache
  // keeps the old one; wordpressAdapter.js): not live, but a run carries on.
  // expected_url is cleared so the keyword-based re-check (liveRecheck.js)
  // can't mark the old page live; a re-publish checks it again.
  if (!operationSucceeded && publishResult.verificationFailed) {
    const fields = notShownFields(publishResult);
    console.warn(`${logTag} published but not shown on the live page — entryId=${entry.id} — ${publishResult.message}`);
    const { error: updateError } = await updateEntryFields(entry.id, fields, { logTag });
    if (updateError) console.error(`${logTag} Supabase update of generation_status='verification_failed' failed:`, updateError);
    return { ...publishResult, committed: false, live: false, liveUrl: null, expectedUrl: null, verify: null };
  }
  if (!operationSucceeded) {
    const errMsg = publishResult.message || publishResult.error || `Publish via ${target.method} failed`;
    console.warn(`${logTag} deploy operation itself failed — entryId=${entry.id} — ${errMsg}`);
    const { error: updateError } = await supabase.from('lpb_pseo_entries').update({ generation_status: 'failed', generation_error: errMsg }).eq('id', entry.id);
    if (updateError) console.error(`${logTag} Supabase update of generation_status='failed' failed:`, updateError);
    return { ...publishResult, committed: false, live: false, liveUrl: null, expectedUrl: null, verify: null };
  }

  // A static page written with the stored site shell: record which shell, so
  // "Retry failed pages" can find pages not on the current one (siteShell.js).
  // Also which connection published it, so a re-publish uses the same one (targetChoice.js).
  const shellHash = shellStampFor(siteProfile, publishResult);
  const stamp = { ...(target.id ? { publish_target_id: target.id } : {}), ...(shellHash ? { site_shell_hash: shellHash } : {}) };
  if (Object.keys(stamp).length) {
    const { error: stampError } = await updateEntryFields(entry.id, stamp, { logTag });
    if (stampError) console.warn(`${logTag} saving publish_target_id/site_shell_hash failed (harmless):`, stampError);
  }

  // SCRUM-161: Stop clicked while the commit was in flight. The commit can't
  // be taken back, but nothing after it (site rebuild, live check) runs, and
  // the page reads "Stopped" with a note, not a half-finished publish.
  if (shouldStop()) {
    const expectedUrl = resolveExpectedLiveUrl({ publishResult, targetMethod: target.method, sourceUrl: project?.source_url || null });
    const fields = stoppedAfterCommitFields(expectedUrl);
    const { error: updateError } = await updateEntryFields(entry.id, fields, { logTag });
    if (updateError) console.error(`${logTag} saving the stopped-after-commit result failed:`, updateError);
    console.log(`${logTag} stopped by user right after the commit — no rebuild or live check — entryId=${entry.id}`);
    return { ...publishResult, committed: true, live: false, stopped: true, liveUrl: null, expectedUrl, verify: null };
  }

  // The connection's URL check (urlProbe.js) found the site doesn't serve its
  // folder: keep the commit, but say so now instead of rebuilding and waiting
  // 8 minutes for a URL that can't answer.
  if (target.method === 'github' && isUnservedStaticFile(target.config?.urlCheck, publishResult.filePath)) {
    const expectedUrl = resolveExpectedLiveUrl({ publishResult, targetMethod: target.method, sourceUrl: project?.source_url || null });
    const fields = notServingFields(target, expectedUrl);
    const { error: updateError } = await updateEntryFields(entry.id, fields, { logTag });
    if (updateError) console.error(`${logTag} saving the not-serving result failed:`, updateError);
    console.warn(`${logTag} ${fields.generation_error} — entryId=${entry.id}`);
    return { ...publishResult, committed: true, live: false, stopped: false, notServing: true, liveUrl: null, expectedUrl, verify: null };
  }

  const sourceUrl = project?.source_url || null;
  // Prefer the adapter's OWN reported URL (Vercel's deployment URL, a
  // WordPress post's real permalink, or a resolved VPS pageUrlTemplate) —
  // see resolveExpectedLiveUrl()'s own comment above for why the
  // deriveExpectedLiveUrl() fallback is scoped to the 'github' method only.
  const expectedUrl = resolveExpectedLiveUrl({ publishResult, targetMethod: target.method, sourceUrl });

  if (afterCommit) {
    console.log(`${logTag} committed — rebuilding the live site via the VPS deploy service — entryId=${entry.id}`);
    const deployed = await afterCommit();
    if (!deployed?.ok) {
      const outcome = deployFailedOutcome(deployed, expectedUrl);
      console.warn(`${logTag} ${outcome.fields.generation_error} — entryId=${entry.id}`);
      const { error: updateError } = await updateEntryFields(entry.id, outcome.fields, { logTag });
      if (updateError) console.error(`${logTag} Supabase update of generation_status='committed' failed:`, updateError);
      return { ...publishResult, ...outcome.result };
    }
    console.log(`${logTag} site rebuilt — ${deployed.liveUrl || 'ok'}`);
  }

  let verify;
  if (expectedUrl) {
    // 'verifying' is written eagerly here, right before the (up to 8-minute)
    // live-check loop starts — so the UI shows a distinct state for this
    // window instead of it being indistinguishable from the much faster
    // commit step above under the old single 'publishing' value.
    const { error: verifyingError } = await supabase.from('lpb_pseo_entries').update({ generation_status: 'verifying' }).eq('id', entry.id);
    if (verifyingError) console.error(`${logTag} Supabase update of generation_status='verifying' failed:`, verifyingError);
    verify = await verifyPageLive({
      url: expectedUrl,
      entryId: entry.id,
      homepageUrl: sourceUrl,
      expectedMarkers: [entry?.keyword, content?.meta?.title, publishResult.filePath].filter(Boolean),
      logTag: '[pseo:live-check]',
      shouldStop,
      // We only committed; the site builds itself and may take minutes (or
      // queue behind its other builds). A 404 then means "not built yet",
      // not "broken": wait the full timeout, and if it still isn't up the
      // page stays 'committed' (re-checked every 10 min) instead of a red
      // "Verification failed".
      waitForRebuild: sitesBuildsItself(target, afterCommit),
    });
  } else {
    console.warn(
      `${logTag} skipping live-check — could not derive a public URL (target=${target.method}, project.source_url=${sourceUrl || '(none)'}, adapter url=${publishResult.url || '(none)'}, publishedPath=${publishResult.filePath || '(none)'})`
    );
    verify = {
      live: false,
      timedOut: false,
      attempts: 0,
      elapsedMs: 0,
      lastStatus: null,
      detail: "Could not derive a public URL to check (the connected target did not report one, and no source_url/published path was available to construct one)",
    };
  }

  const decision = decidePublishVerificationOutcome({ verify, expectedUrl, publishResult });

  // The site builds itself (its own GitHub "Deploy" workflow): if the page
  // isn't live yet, say what that deploy is doing in plain words: still
  // building (nothing to do), or failed (the reason and what to do), instead
  // of "timed out, HTTP 404". Null when there is no workflow to read.
  let siteDeployNote = null;
  if (!decision.live && !decision.stopped && sitesBuildsItself(target, afterCommit) && publishResult.commitSha) {
    siteDeployNote = await describeSiteDeploy({ target, sha: publishResult.commitSha }).catch(() => null);
    if (siteDeployNote) decision.fields.generation_error = siteDeployNote;
  }

  if (decision.live) {
    // `verified_at` requires a schema migration (supabase/schema.sql) that
    // may not have been applied yet in a given environment — and Supabase
    // fails the ENTIRE update if even one column doesn't exist (a known,
    // previously-hit gotcha in this codebase, CLAUDE.md §9). Rather than let
    // that silently drop status/live_url/page_path/published_at too (a real
    // bug this fix closes — those genuinely-earned fields were being lost
    // over one missing optional column), try the full update first, and
    // only on THAT specific failure mode retry without verified_at, so the
    // fields that matter most always land even in an environment that
    // hasn't run the migration yet.
    const { error: updateError } = await updateEntryFields(entry.id, decision.fields, { logTag });
    if (updateError) {
      // Same "the operation itself succeeded, this is only a bookkeeping
      // problem" convention as every other final-Supabase-update site in
      // this codebase — never misreport a real, verified success as a
      // failure over a DB write error.
      console.error(`${logTag} Supabase update after verified live publish failed:`, updateError);
    }
    console.log(`${logTag} LIVE confirmed — entryId=${entry.id} url=${expectedUrl} attempts=${verify.attempts} elapsedMs=${verify.elapsedMs}`);
  } else if (!decision.stopped && !afterCommit && !siteDeployNote && (noDeployWarning || (target.method === 'github' && (await getVerifiedDeploymentTarget(project.id)) === null))) {
    // Diagnostic-only enrichment (CLAUDE.md's "prevent future publishes from
    // getting silently stuck" fix) — a 'github' source target with no
    // connected deployment target (vps/vercel/wordpress) can commit
    // successfully but has nothing that ever deploys that commit to a live
    // server; liveCheck.js's own generic "not found"/"timed out" message
    // gives no hint of that. This ONLY prepends context to the message an
    // unconfirmed publish would already have gotten — it never changes
    // `generation_status`, never touches a live/successful outcome (that
    // branch is handled entirely above and is unaffected), and costs one
    // extra read only on this already-non-live path, never on a normal
    // successful publish.
    const diagnostic = noDeployWarning
      ? `${noDeployWarning} `
      : 'No deployment target is connected for this project — the GitHub commit likely succeeded, but nothing will deploy it to a live server unless this repository has its own external CI/CD. Connect a VPS/Vercel/WordPress deployment target under Manage Connections if this site does not already auto-deploy from GitHub. ';
    decision.fields.generation_error = diagnostic + (decision.fields.generation_error || '');
    const outcomeLabel = decision.fields.generation_status === 'verification_failed' ? 'verification failed (definitive)' : 'committed but NOT confirmed live';
    console.warn(`${logTag} ${outcomeLabel} (no deployment target connected) — entryId=${entry.id} expectedUrl=${expectedUrl || '(none)'} — ${verify.detail}`);
    const { error: updateError } = await updateEntryFields(entry.id, decision.fields, { logTag });
    if (updateError) console.error(`${logTag} Supabase update of generation_status='${decision.fields.generation_status}' failed:`, updateError);
  } else {
    const outcomeLabel = decision.stopped ? 'stopped by user' : decision.fields.generation_status === 'verification_failed' ? 'verification failed (definitive)' : 'committed but NOT confirmed live';
    console.warn(`${logTag} ${outcomeLabel} — entryId=${entry.id} expectedUrl=${expectedUrl || '(none)'} — ${verify.detail}`);
    const { error: updateError } = await updateEntryFields(entry.id, decision.fields, { logTag });
    if (updateError) console.error(`${logTag} Supabase update of generation_status='${decision.fields.generation_status}' failed:`, updateError);
  }

  // `committed` normalizes across every adapter's own field naming
  // (github's { ok, committed }, the newer adapters' { success }) into one
  // boolean callers (autoRunner.js) can rely on regardless of which target
  // method actually ran — true whenever the underlying deploy operation
  // itself succeeded, independent of whether live-verification confirmed it.
  // `stopped` lets processEntriesSequentially() (autoRunner.js) distinguish
  // an intentional user Stop from either a genuine failure or the ordinary
  // ambiguous-timeout 'committed' outcome.
  return {
    ...publishResult,
    committed: operationSucceeded,
    live: decision.live,
    stopped: Boolean(decision.stopped),
    liveUrl: decision.live ? expectedUrl : null,
    expectedUrl,
    verify,
  };
}

// Combines a project's SOURCE connection (method='github' — commits the
// page) with its DEPLOYMENT connection (method='vercel'/'vps'/'wordpress' —
// makes it live) — "GitHub source and Vercel/VPS deployment as two separate
// connections" (CLAUDE.md's Final Stage: Deployment Integration). Only
// Vercel's deploy() actually NEEDS git coordinates (an exact commit sha to
// build from); vps/wordpress publish content directly and never look at
// them. Coordinates are threaded through target.config (config.gitCommit,
// a plain object spread) rather than a new parameter — publishViaTarget()'s
// dispatch signature ({target, project, entry, content, blueprint}) never
// needs to change for any method.
//
// If the commit step itself fails, this throws (never silently returns a
// "not live" result) — there's no point calling a deployment adapter with
// no commit for it to deploy, same "can't proceed without a real prerequisite"
// principle as every other hard failure in this pipeline.
async function publishToDeploymentTarget({ sourceTarget, deploymentTarget, project, entry, content, blueprint, siteProfile, logTag }) {
  if (deploymentTarget.method === 'vercel' && sourceTarget) {
    console.log(`${logTag} committing via the connected GitHub source target before Vercel deployment — entryId=${entry.id}`);
    const commitResult = await publishViaTarget({ target: sourceTarget, project, entry, content, blueprint, siteProfile });
    if (!commitResult.ok) {
      throw new Error(commitResult.message || 'Committing via the connected GitHub source target failed');
    }
    const { owner, repo, branch } = sourceTarget.config || {};
    const syntheticTarget = {
      ...deploymentTarget,
      config: { ...deploymentTarget.config, gitCommit: { owner, repo, branch: branch || 'main', sha: commitResult.commitSha } },
    };
    return publishToVerifiedTarget({ target: syntheticTarget, project, entry, content, blueprint, siteProfile, logTag });
  }
  // vps/wordpress (git coordinates irrelevant to them either way), or a
  // vercel deployment target with no connected source (falls back to
  // vercelAdapter.js's own Deploy-Hook-trigger/poll-latest path — see that
  // module's own comment).
  return publishToVerifiedTarget({ target: deploymentTarget, project, entry, content, blueprint, siteProfile, logTag });
}

// Determines and runs the correct connected-target publish path for a
// project — shared by publishEntry() below and POST /rerender
// (pseoRoutes.js) so the source/deployment-target dispatch logic can never
// drift between the two call sites. Returns null when no connected target
// applies at all, so the caller falls through to its OWN existing no-target
// behavior (publishEntry()'s no-publishing-integration message or
// publishPage(); /rerender's own equivalent), completely unchanged.
//
// Deployment targets (vercel/vps/wordpress) are only consulted for EXTERNAL
// projects (project.source_url set) — a normal LPB-generated project already
// has its own complete, hardwired commit+deploy pipeline (github_sync +
// vps-deploy-service, CLAUDE.md §7) that this system was never meant to
// replace; connecting a vercel/vps/wordpress target to a non-external
// project is accepted (not blocked) but simply isn't used here — a
// documented limitation, not a silent bug. The SOURCE lookup (github) is
// NOT scoped this way — it's the exact same lookup/behavior this codebase
// already had before multi-connection support existed.
export async function publishViaConnectedTargets({ project, entry, content, blueprint, siteProfile, logTag, deps = {} }) {
  const targets = await (deps.getVerifiedPublishTargets || getVerifiedPublishTargets)(project.id);
  let sourceTarget;
  let deploymentTarget = null;
  if (!project.source_url) {
    sourceTarget = pickSourceTarget(targets); // builder projects: their own repo, as before
  } else {
    // The page's own connection (or, for a new page, one with credentials) —
    // targetChoice.js. Never a connection with no saved credentials.
    const choice = choosePublishTarget({ entry, targets });
    if (!choice.target) {
      if (!choice.reason) return null; // no connection at all
      console.warn(`${logTag} not published — ${choice.reason} (${choice.method || 'no usable connection'}) — entryId=${entry?.id}`);
      return { ok: false, success: false, published: false, committed: false, live: false, message: choice.reason };
    }
    console.log(`${logTag} publishing via ${choice.target.method} (${choice.how}) — entryId=${entry?.id}`);
    if (isSourceTarget(choice.target)) {
      sourceTarget = choice.target;
    } else {
      deploymentTarget = choice.target;
      sourceTarget = pickSourceTarget(targets.filter(hasCredentials)); // only Vercel uses it (commit first)
    }
  }

  // A GitHub connection whose page URL was never checked (urlProbe.js): check
  // it now against the pages already in its folder (never a probe commit
  // here), so this publish and its live check use the URL that really works.
  if (project.source_url && !deploymentTarget && sourceTarget?.method === 'github' && needsUrlCheck(sourceTarget.config?.urlCheck)) {
    const checked = await (deps.runUrlCheck || runUrlCheck)({ target: sourceTarget, project, allowProbe: false });
    if (checked?.config) {
      sourceTarget = { ...sourceTarget, config: checked.config };
      console.log(`${logTag} connection URL checked on first publish — ${checked.status}${checked.urlPattern ? ` (${checked.urlPattern})` : ''}`);
    }
  }

  // A static/VPS page for a project with no stored header & footer yet:
  // capture it now (siteShell.js), once, so every page uses the same shell.
  if (project.source_url && !siteProfile?.siteShell && projectUsesShell({ deploymentTarget, sourceTarget })) {
    const siteShell = await ensureSiteShell(project);
    if (siteShell) siteProfile = { ...siteProfile, siteShell };
  }

  // Content preferences (TOC / CTA placement), resolved against the
  // authoritative publishing method for THIS publish and handed to the
  // renderers on the content object (never saved). Default → content as-is.
  const method = deploymentTarget?.method || sourceTarget?.method || null;
  // Every CTA (end, floating, interactive answers) points at the website's
  // verified contact page — resolved here, per publish, so previously saved
  // pages are corrected on re-render without regenerating their content.
  let destinationContent = content;
  if (project.source_url && content?.cta) {
    const destination = await resolveContactDestination({ siteUrl: project.source_url, siteProfile });
    if (destination.verified) console.log(`${logTag} CTA destination — verified contact page ${destination.path} (${destination.source})`);
    else console.warn(`${logTag} CTA destination — ${destination.reason}; CTA is shown without a link`);
    destinationContent = withContactDestination(content, destination);
  }
  const presentation = resolvePresentation(project, method, destinationContent);
  for (const note of presentation.notes) console.log(`${logTag} presentation — ${note}`);
  const renderContent = isDefaultPresentation(presentation) ? destinationContent : { ...destinationContent, presentation };
  if (!isDefaultPresentation(presentation)) console.log(`${logTag} presentation — method=${method} toc=${presentation.toc} cta=${presentation.cta} mode=${presentation.ctaMode}`);

  if (deploymentTarget) {
    return publishToDeploymentTarget({ sourceTarget, deploymentTarget, project, entry, content: renderContent, blueprint, siteProfile, logTag });
  }
  if (sourceTarget) {
    // Builder projects (no source_url) keep their existing path.
    if (!project.source_url) return publishToVerifiedTarget({ target: sourceTarget, project, entry, content: renderContent, blueprint, siteProfile, logTag });
    // External site, GitHub connection, no deployment target: decide how the
    // commit reaches the live site BEFORE committing (deployPath.js): rebuild
    // our VPS site after the commit, or commit as before (with a "Not
    // deployed" warning if nothing we know of deploys it).
    const deployPath = await (deps.resolveSourceDeployPath || resolveSourceDeployPath)({ project, sourceTarget });
    const plan = publishPlan(deployPath);
    if (plan.noDeployWarning) console.warn(`${logTag} no known deploy path — committing anyway — ${deployPath.detail}`);
    return publishToVerifiedTarget({ target: sourceTarget, project, entry, content: renderContent, blueprint, siteProfile, logTag, ...plan });
  }
  return null;
}

// Re-publishes many already-published static pages of a GitHub-source
// project (site-shell re-render) from their saved content: no AI, no credits.
// Same rendering as publishViaConnectedTargets() (CTA destination,
// presentation), but the pages go in a few commits, the site is rebuilt ONCE
// at the end, and then each page is live-checked. Returns one result per page:
// { entryId, ok, status?, error? }. A page whose commit failed is left as it
// was (it is still live with its old copy).
export const RECHECK_AFTER_TIMEOUT_MS = 30 * 1000;
export async function republishStaticPagesToGithub({ project, sourceTarget, pages, siteProfile, logTag = '[pseo:republish-batch]', deps = {} }) {
  const update = deps.updateEntryFields || updateEntryFields;
  const verify = deps.verifyPageLive || verifyPageLive;
  const destination = project.source_url ? await (deps.resolveContactDestination || resolveContactDestination)({ siteUrl: project.source_url, siteProfile }) : null;
  const items = pages.map((entry) => {
    let content = entry.generated_content;
    if (destination && content?.cta) content = withContactDestination(content, destination);
    const presentation = resolvePresentation(project, 'github', content);
    return { entry, content: isDefaultPresentation(presentation) ? content : { ...content, presentation } };
  });

  const results = await (deps.publishStaticBatchToGithub || publishStaticBatchToGithub)({ target: sourceTarget, project, items, siteProfile });
  const committed = results.filter((r) => r.ok);
  if (!committed.length) return results;
  if (committed.every((r) => isUnservedStaticFile(sourceTarget.config?.urlCheck, r.filePath))) {
    for (const result of committed) {
      const expectedUrl = resolveExpectedLiveUrl({ publishResult: { url: result.url, filePath: result.filePath }, targetMethod: 'github', sourceUrl: project.source_url });
      const fields = { ...notServingFields(sourceTarget, expectedUrl), ...(sourceTarget.id ? { publish_target_id: sourceTarget.id } : {}) };
      await update(result.entryId, fields, { logTag });
      result.status = 'committed';
    }
    return results;
  }

  // One rebuild for all the pages (our VPS deploy service), or none when the
  // site deploys itself; "Not deployed" when nothing we know of deploys it.
  const plan = (deps.publishPlan || publishPlan)(await (deps.resolveSourceDeployPath || resolveSourceDeployPath)({ project, sourceTarget }));
  const deployed = plan.afterCommit ? await plan.afterCommit() : { ok: true };
  if (plan.afterCommit) console.log(`${logTag} ${committed.length} page(s) committed — site rebuild ${deployed?.ok ? 'done' : `failed: ${deployed?.detail}`}`);

  let quickCheck = false;
  for (const result of committed) {
    const entry = pages.find((e) => e.id === result.entryId);
    const expectedUrl = resolveExpectedLiveUrl({ publishResult: { url: result.url, filePath: result.filePath }, targetMethod: 'github', sourceUrl: project.source_url });
    let fields;
    if (!deployed?.ok) {
      fields = deployFailedOutcome(deployed, expectedUrl).fields;
    } else {
      const check = await verify({
        url: expectedUrl,
        entryId: entry.id,
        homepageUrl: project.source_url,
        expectedMarkers: [entry.keyword, entry.generated_content?.meta?.title, result.filePath].filter(Boolean),
        logTag: '[pseo:live-check]',
        // Once one page timed out the site isn't serving new commits yet: don't wait 8 minutes per page.
        ...(quickCheck ? { timeoutMs: RECHECK_AFTER_TIMEOUT_MS } : {}),
      });
      if (!check.live && check.timedOut) quickCheck = true;
      fields = decidePublishVerificationOutcome({ verify: check, expectedUrl, publishResult: { ok: true, filePath: result.filePath, message: `Re-published to ${sourceTarget.config?.owner}/${sourceTarget.config?.repo} (${result.commitSha?.slice(0, 7)})` } }).fields;
      if (!check.live && plan.noDeployWarning) fields = { ...fields, generation_error: `${plan.noDeployWarning} ${fields.generation_error || ''}`.trim() };
    }
    const shellHash = shellStampFor(siteProfile, result); // this page now carries the current shell
    const stamped = { ...fields, ...(sourceTarget.id ? { publish_target_id: sourceTarget.id } : {}), ...(shellHash ? { site_shell_hash: shellHash } : {}) };
    const { error } = await update(entry.id, stamped, { logTag });
    if (error) console.error(`${logTag} saving the result for ${entry.id} failed:`, error);
    result.status = fields.generation_status;
  }
  return results;
}

// Core "keyword -> live page" pipeline for ONE entry — shared by POST
// /publish, POST /publish-batch, and the scheduler's runScheduledPublishes()
// (server/pseo/scheduler.js) so none of the three can drift out of sync.
// Throws on failure (publishPage()'s own step-tagged errors, or
// getContentForEntry()'s underlying planPage() throw) — callers decide how
// to handle that: POST /publish surfaces it as a 502, POST /publish-batch's
// and the scheduler's loops both catch it per-entry and continue.
// Bounded revision budget for the hard validation gate below: 1 initial
// attempt + 1 forced revision (fed the specific validation issues via
// revisionNotes) = 2 total content attempts per page, same "retry once,
// then stop" convention already used throughout this codebase's other
// per-piece retries (contentWriter.js's SECTION_RETRIES, githubSync.js's
// polling, etc.) rather than an unbounded/expensive retry loop.
const MAX_VALIDATION_ATTEMPTS = 2;

// `feedback` (optional string) and `intelligentRegenerate` (optional
// boolean, default false) — the "Regenerate" feature (distinct from a plain
// `regenerate: true` re-roll, which every existing caller of this function
// keeps using completely unchanged). When `intelligentRegenerate` is true,
// BEFORE the validation/generation loop below even starts, this analyzes
// the entry's CURRENT content (regenerateAnalysis.js's analyzePreviousPage()
// — reusing seoValidation.js's own validatePage() as the actual "what's
// wrong" engine, never a second heuristic) and seeds the first attempt's
// revisionNotes with the result, merged with `feedback` if the user
// provided any (buildRegenerationRevisionNotes() — feedback is always
// ADDITIONAL to the automatic analysis, never a replacement for it, and a
// blank feedback string still carries real, specific automatic notes rather
// than triggering a blind re-roll). Every other caller (POST /publish,
// POST /publish-batch, the scheduler, autoRunner.js) never sets this flag,
// so their behavior is completely unchanged.
export async function publishEntry({ project, entry, regenerate, logTag, feedback, intelligentRegenerate = false, creditKey = null }) {
  // --- SEO/content validation stage — a HARD GATE, not advisory. ---
  // Was previously advisory-only (logged, never blocked). Now: content that
  // fails validation (missing/bad meta title, broken heading hierarchy,
  // over the 1,000-1,200 word target, duplicate content, or a repeated FAQ
  // question across pages — seoValidation.js) gets ONE forced revision, fed
  // the specific failed checks via revisionNotes (getContentForEntry() ->
  // planPage()/writePageContent()) so the retry actually addresses what
  // failed rather than re-rolling blindly. Still failing after that: this
  // throws, which reaches the exact same failure handling every other
  // publish failure already goes through (processEntriesSequentially()'s
  // try/catch in autoRunner.js marks the entry 'failed' and stops the
  // sequential run; POST /publish's own catch in pseoRoutes.js surfaces a
  // 502) — no new failure-handling code needed anywhere else.
  //
  // If validatePage() (or the existingPublishedPages lookup around it)
  // itself throws unexpectedly — a genuinely broken validator, not a normal
  // validation failure — this does NOT block publishing: a broken quality
  // gate must never be able to take down every real publish, same
  // "advisory-on-crash" convention already used for extractKnowledgeBase()'s
  // call site above.
  let siteProfile, blueprint, content, usedSavedContent, companyDataText, knowledgeBase, wordCountTarget;
  let validation = null;
  let validationCrashed = false;
  let revisionNotes = null;
  let attemptNum = 0;

  // --- Intelligent Regenerate — analyze the OLD content before it's
  // replaced, and seed the first attempt's revisionNotes with the result
  // (see this function's own comment above). Runs BEFORE the loop so
  // attempt 1 already carries real, specific improvement notes — not just
  // the internal validation-gate's own (attemptNum > 1)-only forced
  // revision, which only ever reacts to a failure of the NEW content, never
  // analyzes the old one. `entry.generated_content` is still the OLD value
  // here — getContentForEntry() below hasn't overwritten it in the DB yet.
  if (intelligentRegenerate) {
    const analysisSiteProfile = await readSiteProfile(project);
    const analysisCompanyData = await loadCompanyData(project.id);
    const analysisExistingPages = await fetchExistingPublishedPages(project.id, entry.id);
    const analysisWordCountTarget = resolveWordCountTarget(effectiveWordCountTarget(entry, project));
    const { automaticNotes } = analyzePreviousPage({
      entry,
      project,
      siteProfile: analysisSiteProfile,
      companyDataText: analysisCompanyData,
      existingPublishedPages: analysisExistingPages,
      wordCountTarget: analysisWordCountTarget,
    });
    revisionNotes = buildRegenerationRevisionNotes({ automaticNotes, feedback });
    console.log(
      `${logTag} intelligent regenerate — entryId=${entry.id} automaticNotes=${automaticNotes.length} hasUserFeedback=${Boolean(feedback && feedback.trim())}`
    );
  }

  while (true) {
    attemptNum++;
    ({ siteProfile, blueprint, content, usedSavedContent, companyDataText, knowledgeBase, wordCountTarget } = await getContentForEntry({
      project,
      entry,
      // First attempt honors the caller's own `regenerate`/`intelligentRegenerate`
      // flags (and their usual cache-reuse behavior); a forced revision
      // (attemptNum > 1) always regenerates — there's nothing valid to
      // cache-reuse from an attempt that just failed validation.
      regenerate: Boolean(regenerate) || Boolean(intelligentRegenerate) || attemptNum > 1,
      logTag,
      revisionNotes,
      // The automatic quality-check rewrite is not charged again.
      chargeCredits: attemptNum === 1,
      creditKey,
      // ...and reuses attempt 1's stats: never a second web search for the
      // same page (`null` when attempt 1 had none).
      reuseStats: statsToReuse(attemptNum, content),
    }));

    let existingPublishedPages = [];
    try {
      existingPublishedPages = await fetchExistingPublishedPages(project.id, entry.id);
      validation = validatePage({ content, blueprint, siteProfile, entry, companyDataText, knowledgeBase, existingPublishedPages, resourceMap: project.resource_map, wordCountTarget });
      console.log(
        `${logTag} SEO validation (attempt ${attemptNum}/${MAX_VALIDATION_ATTEMPTS}) — score=${validation.score} valid=${validation.valid} issues=${validation.issues.length}`
      );
    } catch (err) {
      console.error(`${logTag} SEO validation failed unexpectedly — continuing without a quality gate for this publish:`, err);
      validationCrashed = true;
      break;
    }

    // Deterministic fixes before failing or rewriting (contentAutoFix.js, no
    // AI): drop just the sentences with unsupported figures, fix the meta
    // title. Kept (and saved) only if the page validates no worse.
    if (!validation.valid) {
      const fix = autoFixContent({ content, validation, blueprint, entry, companyName: project.company_name });
      if (fix.changes.length) {
        const after = validatePage({ content: fix.content, blueprint, siteProfile, entry, companyDataText, knowledgeBase, existingPublishedPages, resourceMap: project.resource_map, wordCountTarget });
        if (after.errors.length <= validation.errors.length && after.score >= validation.score) {
          console.log(`${logTag} auto-fixed (no AI): ${fix.changes.join('; ')} — score ${validation.score} -> ${after.score}, valid=${after.valid}`);
          content = fix.content;
          validation = { ...after, autoFixes: fix.changes };
          const { error: saveError } = await updateEntryFields(entry.id, { generated_content: content }, { logTag });
          if (saveError) console.error(`${logTag} saving the auto-fixed content failed:`, saveError);
        }
      }
    }

    if (validation.valid || attemptNum >= MAX_VALIDATION_ATTEMPTS) break;

    console.warn(
      `${logTag} content failed quality validation (attempt ${attemptNum}/${MAX_VALIDATION_ATTEMPTS}) — forcing a revision: ${validation.issues.join('; ')}`
    );
    revisionNotes = validation.issues;
  }

  if (!validationCrashed && validation && !validation.valid) {
    throw new Error(
      `Content failed quality validation after ${attemptNum} attempt(s) (score ${validation.score}/100): ${validation.issues.slice(0, 5).join('; ')}`
    );
  }

  const rendered = renderPageTsx({
    content,
    blueprint,
    siteProfile,
    entry,
    slug: entry.keyword,
    companyName: project.company_name,
  });

  // --- External publishing target(s) (CLAUDE.md §16, Final Stage:
  // Deployment Integration) ---
  // Checked FIRST, ahead of the source_url no-integration block below: a
  // project with a VERIFIED connected source and/or deployment target
  // always publishes through that instead — this is what makes "a verified
  // external publishing target must no longer be blocked by the
  // no-publishing-integration fallback" true. publishViaConnectedTargets()
  // only ever uses a target whose last verification actually succeeded, so
  // a saved-but-unverified or failed target is never silently used here.
  const targetResult = await publishViaConnectedTargets({ project, entry, content, blueprint, siteProfile, logTag });
  if (targetResult) {
    return { ...targetResult, usedSavedContent, validation };
  }

  // --- Publishing gate for external-website projects with NO connected
  // target (CLAUDE.md §14) ---
  // An external project (project.source_url set) with no verified publish
  // target above has no GitHub repo and never will — there's no connected
  // deployment/repository/CMS to push a generated page to. publishPage()
  // itself already refuses cleanly when `github_repo` is missing (a real,
  // useful guard for a normal LPB project that simply hasn't finished
  // github_sync YET), but that error is worded for that case and isn't a
  // fitting or graceful outcome for a project that will NEVER have a
  // github_repo. Checking `project.source_url` specifically (rather than
  // just `!project.github_repo`) keeps this branch scoped to external
  // projects only — a normal LPB project with no github_repo yet still
  // falls through to publishPage()'s existing behavior, completely
  // unchanged. The content was still fully written, validated, and rendered
  // above — only the publish step itself is skipped, and the result says so
  // plainly rather than ever claiming an external site was published.
  if (project.source_url) {
    console.log(`${logTag} external project (source_url=${project.source_url}) — skipping GitHub/VPS publish, returning generated output`);
    return {
      ok: true,
      published: false,
      reason: 'no-publishing-integration',
      message:
        'This project is based on an external website with no connected deployment/repository integration. The page was generated and validated, but could not be published anywhere — see tsxSource for the generated component.',
      tsxSource: rendered.tsxSource,
      routePath: rendered.routePath,
      componentName: rendered.componentName,
      filePath: rendered.filePath,
      validation,
      usedSavedContent,
    };
  }

  const publishResult = await publishPage({ project, rendered, entry, siteProfile, content });
  return { ...publishResult, usedSavedContent, validation };
}

// ==== Permanent delete (Feature 1) ====
// Removes a PSEO page's artifacts from every system PSEO Agent actually
// controls, and independently verifies removal where possible. Deliberately
// does NOT touch the database row at all — that decision (and the actual
// delete/soft-delete) belongs entirely to the caller (pseoRoutes.js's
// DELETE endpoint), consistent with this feature's own required safety
// order: external cleanup must succeed (or be confirmed absent/idempotent)
// BEFORE the database record is ever considered gone.
//
// Scoped strictly to entry.page_path/entry.live_url/entry.keyword — the
// DB's own record of exactly what THIS entry published — never a
// fuzzy/text-similarity match against any other entry, and never touches
// anything belonging to a different entry.
//
// At most one of the two GitHub paths below applies to any given project —
// an internal LPB project has project.github_repo (this app's own central
// token); an external project has a connected 'github' publish target
// instead (a user's own token/repo) — never both, the same mutual
// exclusivity publishEntry()'s own publish path already relies on
// (publishViaConnectedTargets() vs. publishPage()).
export async function deletePseoEntry({ project, entry, logTag = '[pseo:delete]' }) {
  const result = { github: null, deployment: null, verification: null };

  try {
    if (project.source_url) {
      const sourceTarget = await getVerifiedSourceTarget(project.id);
      if (sourceTarget && sourceTarget.method === 'github') {
        console.log(`${logTag} removing GitHub artifacts via connected source target — entryId=${entry.id}`);
        result.github = await removePageFromGithubTarget({ target: sourceTarget, entry });
      } else {
        result.github = { attempted: false, removed: [], notFound: [], reason: 'no verified GitHub source target connected for this project' };
      }
    } else if (project.github_repo) {
      console.log(`${logTag} removing GitHub artifacts from this project's own repo — entryId=${entry.id}`);
      const siteProfile = await readSiteProfile(project);
      result.github = await removePageFromRepo({ project, entry, siteProfile });
    } else {
      result.github = { attempted: false, removed: [], notFound: [], reason: 'project has no github_repo and no source_url — nothing on GitHub to remove' };
    }
  } catch (err) {
    console.error(`${logTag} GitHub artifact removal failed — entryId=${entry.id}:`, err);
    result.github = { attempted: true, error: err.message, removed: [], notFound: [] };
  }

  // Deployment-target removal (vercel/vps/wordpress) — only consulted for
  // external projects, same scoping publishViaConnectedTargets() itself
  // already uses for the publish side. Vercel has no separately-deletable
  // artifact: it always serves whatever the connected GitHub source
  // currently contains, so the GitHub removal above (when a source target
  // is connected) is what actually takes the page down on Vercel's next
  // deploy — there is nothing further for this app to delete via Vercel's
  // own API without touching an immutable past deployment snapshot, which
  // would be cosmetic, not functional (a git-linked Vercel project always
  // serves its LATEST deployment, never a specific pinned one).
  try {
    if (project.source_url) {
      const deploymentTarget = await getVerifiedDeploymentTarget(project.id);
      if (deploymentTarget?.method === 'vps') {
        console.log(`${logTag} removing artifact via connected VPS target — entryId=${entry.id}`);
        result.deployment = await deleteFromVpsTarget({ target: deploymentTarget, entry });
      } else if (deploymentTarget?.method === 's3') {
        console.log(`${logTag} removing artifact via connected S3 target — entryId=${entry.id}`);
        result.deployment = await deleteFromS3Target({ target: deploymentTarget, entry });
      } else if (deploymentTarget?.method === 'wordpress') {
        console.log(`${logTag} removing artifact via connected WordPress target — entryId=${entry.id}`);
        result.deployment = await deleteFromWordpressTarget({ target: deploymentTarget, entry });
      } else if (deploymentTarget?.method === 'vercel') {
        result.deployment = {
          success: true,
          provider: 'vercel',
          notControlled: true,
          message:
            'Vercel serves whatever the connected GitHub source currently contains — there is no separate Vercel artifact to delete. Removing the page from the GitHub source is what takes it down on Vercel\'s next deploy.',
        };
      }
    }
  } catch (err) {
    console.error(`${logTag} deployment-target artifact removal failed — entryId=${entry.id}:`, err);
    result.deployment = { success: false, error: err.message };
  }

  // Live verification — did removal actually take effect at the entry's
  // real, previously-confirmed public URL? Only meaningful for an entry
  // that ever actually reached 'live' (entry.live_url set) — one that only
  // ever reached 'committed'/'verification_failed'/'failed' never had a
  // confirmed public URL to re-check, so there is nothing to verify removal
  // of. Bounded, quick check (liveCheck.js's verifyPageRemoved(), NOT the
  // up-to-8-minute publish-side poll) — a hosting platform that hasn't yet
  // redeployed from the removal commit is reported as `pending`, never
  // silently treated as "removed" just because this app can't directly
  // control that external platform's own deploy timing.
  if (entry.live_url) {
    console.log(`${logTag} verifying removal — entryId=${entry.id} url=${entry.live_url}`);
    result.verification = await verifyPageRemoved({
      url: entry.live_url,
      entryId: entry.id,
      expectedMarkers: [entry.keyword, entry.generated_content?.meta?.title].filter(Boolean),
      logTag: '[pseo:live-check]',
    });
  }

  return result;
}
