-- Run this in the Supabase SQL editor before using the app.

create table if not exists lpb_projects (
  id text primary key,
  repl_id text,
  company_name text not null,
  created_at timestamptz not null default now()
);

create table if not exists lpb_generations (
  id uuid primary key default gen_random_uuid(),
  project_id text references lpb_projects(id),
  user_prompt text not null,
  company_data text,
  final_instruction text,
  bridge_response jsonb,
  status text not null default 'pending',
  created_at timestamptz not null default now()
);

-- Added for the website-scrape + theme + media flow. Idempotent — safe to
-- re-run this whole file against an existing database.
alter table lpb_generations add column if not exists scraped_text text;
alter table lpb_generations add column if not exists theme text;
alter table lpb_generations add column if not exists media_links jsonb;
alter table lpb_generations add column if not exists media_instruction text;

-- Added for pipeline stage tracking + async build-completion polling.
alter table lpb_generations add column if not exists stage text;
alter table lpb_generations add column if not exists stage_status text;
alter table lpb_generations add column if not exists error_message text;
alter table lpb_generations add column if not exists updated_at timestamptz default now();

-- Added for retrieving the image-generation-prompt manifest Replit writes.
alter table lpb_generations add column if not exists image_manifest jsonb;

-- Added for the Gemini image-generation + injection pipeline.
alter table lpb_generations add column if not exists generated_images jsonb;

-- Public bucket for generated images — the bridge's curl-based injection
-- step needs a public URL per image. Equivalent dashboard steps: Storage ->
-- New bucket -> name "lpb-images" -> Public bucket: on -> Create.
insert into storage.buckets (id, name, public)
values ('lpb-images', 'lpb-images', true)
on conflict (id) do nothing;

-- Added for the GitHub sync stage.
alter table lpb_projects add column if not exists github_repo text;
alter table lpb_projects add column if not exists last_pushed_commit text;

-- Added for the validation stage.
alter table lpb_generations add column if not exists validation_result jsonb;

-- Added for the deployment/live stages.
alter table lpb_projects add column if not exists live_url text;
alter table lpb_projects add column if not exists subdomain text;
alter table lpb_generations add column if not exists deploy_result jsonb;

-- Added once real end-to-end testing found the Agent pushes its whole pnpm
-- monorepo workspace, not just the site — the real Vite app lives in a
-- subdirectory (validate.js detects it structurally, see CLAUDE.md §7).
-- '' (empty string) means the repo root, same as no subdirectory detected.
alter table lpb_projects add column if not exists app_dir text;

-- Added for multi-user auth (Supabase Auth, see CLAUDE.md). Denormalized
-- onto both tables — lpb_generations gets its own user_id, not just a join
-- back to lpb_projects — so every route can filter ownership with a single
-- .eq('user_id', ...) rather than a join on every request. Nullable because
-- rows created before auth existed have no owner; see CLAUDE.md for the
-- one-time manual UPDATE that assigns them to an admin account.
alter table lpb_projects add column if not exists user_id uuid references auth.users(id);
alter table lpb_generations add column if not exists user_id uuid references auth.users(id);
create index if not exists lpb_projects_user_id_idx on lpb_projects(user_id);
create index if not exists lpb_generations_user_id_idx on lpb_generations(user_id);

-- PSEO module (Phase 1 scaffold, see CLAUDE.md §14) — fully separate from the
-- main generation pipeline above. One lpb_pseo_plans row per monthly planning
-- cycle per project; one lpb_pseo_entries row per keyword/page within a plan.
-- project_id/user_id are denormalized onto entries too (not just reached via
-- a join back through plan_id), same reasoning as lpb_generations.user_id
-- above — every route can filter ownership/project with a single .eq() per
-- table instead of a join.
create table if not exists lpb_pseo_plans (
  id uuid primary key default gen_random_uuid(),
  project_id text references lpb_projects(id),
  user_id uuid references auth.users(id),
  month_index int not null,
  publish_rate int,
  status text not null default 'draft',
  created_at timestamptz not null default now()
);

create table if not exists lpb_pseo_entries (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid references lpb_pseo_plans(id),
  project_id text references lpb_projects(id),
  user_id uuid references auth.users(id),
  keyword text,
  topic text,
  page_type text,
  seo_notes text,
  geo_notes text,
  aeo_notes text,
  status text not null default 'pending',
  scheduled_date date,
  live_url text,
  page_path text,
  created_at timestamptz not null default now()
);

create index if not exists lpb_pseo_plans_project_id_idx on lpb_pseo_plans(project_id);
create index if not exists lpb_pseo_plans_user_id_idx on lpb_pseo_plans(user_id);
create index if not exists lpb_pseo_entries_plan_id_idx on lpb_pseo_entries(plan_id);
create index if not exists lpb_pseo_entries_project_id_idx on lpb_pseo_entries(project_id);
create index if not exists lpb_pseo_entries_user_id_idx on lpb_pseo_entries(user_id);

-- Persists the page-generation pipeline's two Claude-heavy outputs (step 3's
-- blueprint, step 4's written content) directly on the entry, so re-rendering
-- or re-publishing the same entry can reuse them instead of re-running
-- planPage()/writePageContent() (and researchCompetitors()'s SerpAPI call)
-- every time — see CLAUDE.md §14's publish/render endpoints.
alter table lpb_pseo_entries add column if not exists generated_content jsonb;
alter table lpb_pseo_entries add column if not exists page_blueprint jsonb;

-- Set explicitly by publishPage.js at the exact moment an entry's status
-- flips to 'published' (same "app code sets the timestamp, no DB trigger"
-- convention as lpb_generations.updated_at, CLAUDE.md §9) — added so the
-- "All Generated Pages" view (§14) can show a real publish date instead of
-- falling back to created_at (which reflects planning time, not publish
-- time, and can be weeks earlier). Null for any entry published before this
-- column existed.
alter table lpb_pseo_entries add column if not exists published_at timestamptz;

-- Set only once an external-target publish's page has been independently
-- confirmed reachable at its real public URL (server/pseo/liveCheck.js,
-- called from publishEntry.js's publishToVerifiedTarget() — CLAUDE.md §16's
-- "deployment requirement": a GitHub commit succeeding is NOT deployment
-- success). Distinct from published_at (set at the same moment for a
-- target-based publish, but published_at already existed for the internal
-- publishPage.js path too, where it doesn't imply this same independent
-- live-check ever ran) — kept as its own column rather than overloading
-- published_at's existing meaning for every other caller.
alter table lpb_pseo_entries add column if not exists verified_at timestamptz;

-- Saved when a page is published but NOT confirmed live ('committed' /
-- 'verification_failed'): the URL that was checked and when, so
-- server/pseo/liveRecheck.js can re-check it ("Check live again" button and a
-- 10-minute background job over the last 48 hours).
alter table lpb_pseo_entries add column if not exists expected_url text;
alter table lpb_pseo_entries add column if not exists publish_attempted_at timestamptz;

-- Auto-publish scheduler (CLAUDE.md §14) — one row per PROJECT, not per
-- plan: "publish N pages/day" is a steady-state pacing setting for a
-- project's whole PSEO effort, not something that should reset or need
-- re-configuring every time a new monthly lpb_pseo_plans row is created, and
-- a project can have several plans whose approved entries are all eligible
-- for the same daily pace regardless of which plan they came from. project_id
-- is unique — one schedule per project, upserted by server/pseo/pseoRoutes.js's
-- POST /schedule.
create table if not exists lpb_pseo_schedule (
  id uuid primary key default gen_random_uuid(),
  project_id text references lpb_projects(id) unique,
  user_id uuid references auth.users(id),
  auto_publish_enabled boolean not null default false,
  pages_per_day int not null default 1,
  publish_hour int not null default 9,
  last_run_date date,
  timezone text not null default 'UTC',
  created_at timestamptz not null default now()
);

create index if not exists lpb_pseo_schedule_user_id_idx on lpb_pseo_schedule(user_id);

-- Custom domains — Part 1 of 4 (backend foundation only, see CLAUDE.md).
-- Lets a user point their own domain (mycompany.com) at a generated site
-- via Caddy On-Demand TLS. This table tracks each domain's
-- verification/serving status; DNS verification (server/lib/dnsVerify.js)
-- and the unauthenticated Caddy "ask" endpoint (server/routes/domains.js)
-- are what move a row through pending -> dns_verified -> active.
-- Deliberately does NOT touch the existing per-slug subdomain deploy flow
-- (vps-deploy-service) — a separate, additive layer, served by a catch-all
-- Caddy config in a later part, not per-domain Caddy files.
create table if not exists lpb_custom_domains (
  id uuid primary key default gen_random_uuid(),
  project_id text references lpb_projects(id),
  user_id uuid references auth.users(id),
  -- unique already gives this the fast lookup index the ask endpoint
  -- needs (CLAUDE.md §9's own convention — see lpb_pseo_schedule.project_id
  -- above for the same reasoning) — no separate index needed on `domain`.
  domain text unique not null,
  is_apex boolean not null,
  -- pending -> dns_verified -> active, or failed. No CHECK constraint, same
  -- prose-only-status convention as every other status column in this file.
  status text not null default 'pending',
  dns_target text not null,
  last_checked_at timestamptz,
  verified_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists lpb_custom_domains_project_id_idx on lpb_custom_domains(project_id);
create index if not exists lpb_custom_domains_user_id_idx on lpb_custom_domains(user_id);

-- Added so resumeInterruptedPolls() (buildPoller.js) can tell create vs.
-- update generations apart after a server restart, without the fragile
-- "theme IS NULL means update" heuristic that was the only signal before —
-- 'create' or 'update', set once at row-insert time in generate.js.
alter table lpb_generations add column if not exists mode text;

-- Where that project's generated site's contact-form leads get emailed —
-- explicit, guaranteed field (not incidental to whatever free text ended up
-- in company_data/COMPANY_DATA).
alter table lpb_projects add column if not exists lead_email text;

-- Public URL of an optional uploaded logo (PNG/SVG), stored in the existing
-- lpb-images Storage bucket under a logos/ prefix (server/routes/generate.js)
-- — null when no logo was uploaded, which is a completely valid case (the
-- generated site falls back to a text wordmark).
alter table lpb_projects add column if not exists logo_url text;

-- External-website PSEO projects (CLAUDE.md §14) — a project created from a
-- bare external URL (server/pseo/pseoRoutes.js's POST /external-projects)
-- rather than from this app's own generation pipeline. Null for every
-- existing/normal LPB-generated project. Non-null is the discriminator
-- server/pseo/readSite.js's readSiteProfile() branches on to build a site
-- profile from a live website snapshot instead of a GitHub repo, and that
-- publishEntry.js's publishEntry() checks to skip GitHub/VPS publishing
-- (there is no repo to push to for an arbitrary external site) — these rows
-- deliberately have repl_id/github_repo left null.
alter table lpb_projects add column if not exists source_url text;

-- External publishing targets (CLAUDE.md §16) — where a PSEO project's
-- generated pages should actually be committed/published when the project
-- has no github_repo of its own (an external-website project, source_url
-- set) or otherwise opts to publish somewhere other than this app's own
-- managed GitHub/VPS pipeline. `config` holds NON-secret connection details
-- only (e.g. { owner, repo, branch } for method='github') — never a
-- token/password/key. `encrypted_credentials` holds the actual secret,
-- AES-256-GCM-encrypted server-side (server/lib/credentialsCrypto.js) with a
-- key that lives ONLY in the server's own environment
-- (CREDENTIALS_ENCRYPTION_KEY, CLAUDE.md §4) — never in this database, and
-- this column is never selected back out to a client response (see
-- server/pseo/publishTargets.js's serializePublishTarget()). status is
-- 'pending' (saved but not yet verified) -> 'verified' (confirmed working,
-- read-only — see POST /api/pseo/publish-targets/verify) or 'failed' (the
-- last verification attempt failed); no CHECK constraint, same prose-only
-- status convention as every other status column in this file.
create table if not exists lpb_pseo_publish_targets (
  id uuid primary key default gen_random_uuid(),
  project_id text references lpb_projects(id),
  user_id uuid references auth.users(id),
  method text not null,
  config jsonb not null default '{}'::jsonb,
  encrypted_credentials text,
  status text not null default 'pending',
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists lpb_pseo_publish_targets_user_id_idx on lpb_pseo_publish_targets(user_id);
create index if not exists lpb_pseo_publish_targets_project_id_idx on lpb_pseo_publish_targets(project_id);

-- Multi-connection support ("Final Stage: Deployment Integration") — a
-- project may now hold up to one row PER METHOD at once (e.g. a 'github'
-- SOURCE connection that commits pages, plus a separate 'vercel'/'vps'/
-- 'wordpress' DEPLOYMENT connection that makes them live), instead of the
-- original one-row-per-project-total limit. `method` itself is the
-- source-vs-deployment distinction ('github' is the only source method; the
-- other three are deployment-only) — no new role/purpose column needed.
-- Idempotent: drops whichever constraint (the original single-column one, or
-- this composite one from a prior run) exists, then re-adds the composite
-- one — safe to paste this whole file repeatedly, same convention as every
-- other statement here.
alter table lpb_pseo_publish_targets drop constraint if exists lpb_pseo_publish_targets_project_id_key;
alter table lpb_pseo_publish_targets drop constraint if exists lpb_pseo_publish_targets_project_id_method_key;
alter table lpb_pseo_publish_targets add constraint lpb_pseo_publish_targets_project_id_method_key unique (project_id, method);

-- Sequential auto-generate + auto-publish workflow (CLAUDE.md §16) —
-- fine-grained, per-entry progress for the "Analyze -> generate page 1 ->
-- publish page 1 -> generate page 2 -> ..." pipeline (server/pseo/
-- autoRunner.js), tracked SEPARATELY from the coarse `status` column above
-- (pending/approved/scheduled/published) so the existing manual
-- plan/approve/publish UI (PseoPlan.jsx) and its status semantics are
-- completely untouched by this additive workflow. Values: 'idle' (default —
-- not part of an auto-run, or hasn't started yet), 'queued', 'generating',
-- 'generated' (content+render done — this is the "optional preview"
-- checkpoint), 'publishing', 'verifying' (commit/upload succeeded, now
-- independently confirming the page is actually reachable — can run up to
-- several minutes, shown as its own state so it isn't indistinguishable from
-- the much faster 'publishing' commit step), 'committed' (pushed but
-- liveness could not be independently confirmed within the timeout — an
-- honest, ambiguous non-failure), 'verification_failed' (liveness check
-- returned a DEFINITIVE, non-retryable failure — e.g. a 404/client-side-
-- routing-not-found that reproduced twice in a row — distinct from
-- 'committed', which only ever means "timed out, inconclusive"), 'live'
-- (confirmed reachable), 'stopped' (the user clicked Stop mid-run — an
-- intentional pause, never auto-retried, never treated as a failure), or
-- 'failed' (a genuine error).
alter table lpb_pseo_entries add column if not exists generation_status text not null default 'idle';
alter table lpb_pseo_entries add column if not exists generation_error text;
-- Stop/Resume support: `stopped_by_user` distinguishes an intentional Stop
-- from a genuine failure even though both can otherwise look similar in
-- generation_error text; `stopped_at_stage` records which stage was
-- interrupted ('generating'/'publishing'/'verifying') purely for display
-- ("Stopped at: Publishing") — resume logic itself never reads this column,
-- it only ever looks at generation_status + whether generated_content is
-- already populated (getContentForEntry()'s own cache check), so a stale or
-- missing value here can never cause incorrect resume behavior.
alter table lpb_pseo_entries add column if not exists stopped_by_user boolean not null default false;
alter table lpb_pseo_entries add column if not exists stopped_at_stage text;
-- "Last edited" timestamp — set whenever generated_content actually changes,
-- whether by a full regeneration, a manual save in the page editor, or a
-- single-piece AI rewrite (all three write sites are documented at each
-- column's own use, see PATCH /entry-content/:entryId and POST
-- /regenerate-section in pseoRoutes.js, and getContentForEntry() in
-- publishEntry.js). Distinct from created_at (plan-generation time) and from
-- published_at/verified_at below (which already existed and only ever
-- reflect a successful live publish).
alter table lpb_pseo_entries add column if not exists last_edited_at timestamptz;

-- AI provider/model selection, per PROJECT (not global, not per-request) —
-- a project can have several websites, each choosing its own provider (e.g.
-- Project A on OpenAI/gpt-5.6-terra while Project B stays on Claude). Both
-- nullable: null means "no explicit selection was ever saved" (an
-- older/back-compat project, or one created before this feature existed),
-- which server/lib/aiProvider.js's generateText() treats as "fall back to
-- the AI_PROVIDER env var, then the server's own default" — never silently
-- frozen to a value the project never actually chose. Validated against the
-- central AI_MODELS registry (aiProvider.js) at write time
-- (server/pseo/pseoRoutes.js's resolveProjectAiConfig()), never enforced via
-- a DB CHECK constraint — same prose-only-validation convention as every
-- other status/enum-ish column in this file.
alter table lpb_projects add column if not exists ai_provider text;
alter table lpb_projects add column if not exists ai_model text;

-- Resource-Based CTA feature, Phase 1 (setup-time collection only — no CTA
-- generation yet, see server/pseo/resourceExtraction.js). An OPTIONAL page
-- the user points at during setup (e.g. "https://example.com/resources") —
-- null for every project that didn't provide one, which must behave exactly
-- like a project created before this feature existed. Crawled and extracted
-- ONCE at setup time (POST /analyze-and-run, pseoRoutes.js), not re-crawled
-- per page, so a later "Add Pages to Existing Project" run reuses the same
-- resource_map with zero extra network/AI cost. resource_map's shape:
-- [{ title, url, topic, description }, ...] — every url is one the crawl
-- actually found on the resource page itself, never invented; defaults to
-- an empty array (not null) so every downstream reader can iterate it
-- without a null check, same convention as this file's other jsonb columns
-- that are meant to always be array-shaped (e.g. lpb_pseo_entries.faqs-style
-- fields elsewhere in this schema).
alter table lpb_projects add column if not exists resource_page_url text;
alter table lpb_projects add column if not exists resource_map jsonb not null default '[]'::jsonb;

-- QuickSEO's own public marketing homepage "Contact us" form (src/pages/
-- Contact.jsx) — a visitor who isn't a signed-up user yet leaving their
-- details for the team to follow up with, since there is no real billing/
-- self-serve signup flow yet (see the Pricing section's own honesty note).
-- Deliberately its own table, NOT lpb_pseo_entries/lpb_projects: this has
-- nothing to do with an existing project or a generated site's own contact
-- form (that's routes/leads.js's separate, existing mechanism, keyed by
-- project_id + emailed via Resend to that project's own lead_email) — this
-- is a lead about QuickSEO itself, with no project_id to key off at all.
-- No user_id either — submitted by a visitor who has not signed in.
create table if not exists lpb_pseo_contact_requests (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null,
  company text,
  message text,
  -- 'new' -> 'contacted' -> 'closed'; prose-only, no CHECK constraint, same
  -- convention as every other status-ish column in this file. Set/advanced
  -- only by whoever reviews submissions directly in the Supabase table
  -- editor — no UI in this app reads or writes this column.
  status text not null default 'new',
  created_at timestamptz not null default now()
);
create index if not exists lpb_pseo_contact_requests_created_at_idx on lpb_pseo_contact_requests (created_at desc);

-- Word-count-selector feature — the user's chosen target page length for
-- this entry, e.g. {"min": 1800, "max": 2500}. Nullable and additive:
-- absent/null means exactly the original hardcoded default behavior
-- (contentWriter.js's DEFAULT_RANGE, 1000-1200 words) — no migration is
-- needed for any existing row, and no code path requires this to be set.
-- Validated server-side at write time (server/pseo/wordCountTarget.js's
-- validateWordCountTarget() — positive integers, min < max, max <= 4000)
-- before ever reaching this column; the column itself carries no CHECK
-- constraint, same prose-only-validation convention as every other
-- structured jsonb/status column in this file (application code is the
-- single source of truth for validity, not the schema).
alter table lpb_pseo_entries add column if not exists word_count_target jsonb;

-- Content presentation preferences (page images): null = default behavior
-- (no images). Validated by server/pseo/contentPreferences.js, e.g.
-- {"images":{"mode":"none","count":0}} or {"images":{"mode":"custom","count":2}}.
alter table lpb_projects add column if not exists content_preferences jsonb;

-- Credit system: see supabase/credits.sql (run it once in the SQL editor).

-- Stored site shell (server/pseo/siteShell.js): the client site's real
-- header, footer, page wrappers, head CSS references, <html>/<body>
-- attributes, favicon and analytics tag, captured once from an inner page in
-- a headless browser. Static/VPS pages are wrapped in it instead of
-- re-scraping the site for every page. The CSS text lives in
-- lpb_site_shell_css (one row per content-hashed file name) so project rows,
-- which are often read with select('*'), stay small.
alter table lpb_projects add column if not exists site_shell jsonb;

create table if not exists lpb_site_shell_css (
  project_id text not null references lpb_projects(id) on delete cascade,
  name text not null,
  css text not null,
  created_at timestamptz not null default now(),
  primary key (project_id, name)
);
-- Server (service role) only, like the credit tables.
alter table lpb_site_shell_css enable row level security;

-- The stored site shell (lpb_projects.site_shell.hash) a page was last
-- published with as a static file (server/pseo/siteShell.js). Pages whose
-- stamp is missing or older than their project's current shell are what the
-- admin "Retry failed pages" re-renders.
alter table lpb_pseo_entries add column if not exists site_shell_hash text;

-- The publishing connection a page was last published with
-- (server/pseo/targetChoice.js): when a project has more than one (e.g. a
-- GitHub repo and a VPS upload), a re-publish goes through the same one.
alter table lpb_pseo_entries add column if not exists publish_target_id uuid references lpb_pseo_publish_targets(id) on delete set null;

-- Daily drip publishing (server/pseo/dripCampaigns.js). One row per
-- campaign: a keyword list saved as a plan whose pages wait at
-- generation_status 'drip_waiting', released pages_per_day at a time at
-- publish_hour (local to timezone). Additive only; run once in the Supabase
-- SQL editor before the server code that uses it ships.
-- status: active -> paused <-> active -> completed, or cancelled.
create table if not exists lpb_pseo_drip_campaigns (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references lpb_projects(id) on delete cascade,
  user_id uuid references auth.users(id),
  plan_id uuid not null references lpb_pseo_plans(id) on delete cascade,
  pages_per_day int not null,
  publish_hour int not null default 9,
  timezone text not null default 'UTC',
  status text not null default 'active',
  pause_reason text,
  total_pages int not null default 0,
  batches_started int not null default 0,
  -- local date (in `timezone`) of the last released batch: one batch a day
  last_run_date date,
  last_batch_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists lpb_pseo_drip_campaigns_project_id_idx on lpb_pseo_drip_campaigns(project_id);
create index if not exists lpb_pseo_drip_campaigns_status_idx on lpb_pseo_drip_campaigns(status);
-- Server (service role) only, like the credit tables.
alter table lpb_pseo_drip_campaigns enable row level security;

-- "Automated pages": the AI model + Content Preferences a batch was started
-- with (server/pseo/generationOptions.js), so every page of a bulk run or a
-- daily drip uses them even if the project's settings change later.
-- { ai_provider, ai_model, content_preferences }; null = use the project's.
alter table lpb_pseo_plans add column if not exists generation_options jsonb;
alter table lpb_pseo_drip_campaigns add column if not exists generation_options jsonb;

-- Exact keywords: a keyword the user typed, pasted, uploaded or edited, stored
-- exactly as written (trimmed only). When set, the page's H1, WordPress post
-- title, Rank Math focus keyword and the start of its meta title use it
-- unchanged (server/pseo/exactKeyword.js). null = an AI-discovered keyword.
alter table lpb_pseo_entries add column if not exists exact_keyword text;

-- Content type for "Automated pages" (server/pseo/contentTypes.js,
-- supabase/content-type-migration.sql). null = made as before.
alter table lpb_pseo_entries add column if not exists content_type text;
