import { supabase } from '../lib/supabase.js';

// The AI model and Content Preferences a batch of "Automated pages" is made
// with: snapshotted from the project when the batch starts, and stored on its
// plan (lpb_pseo_plans.generation_options) and, for a daily drip, on its
// campaign (lpb_pseo_drip_campaigns.generation_options). Every page of the
// batch is generated with that snapshot, so changing the project's settings
// later (e.g. for "Create new pages") doesn't change a batch already running.
// Generation reads these three fields off `project` (buildAiConfig(),
// readContentPreferences(), the credit rules), so the snapshot is applied by
// overlaying it on the project.
const OPTION_FIELDS = ['ai_provider', 'ai_model', 'content_preferences'];

export function snapshotGenerationOptions(project) {
  return Object.fromEntries(OPTION_FIELDS.map((key) => [key, project?.[key] ?? null]));
}

// The project as a batch's pages see it. No snapshot (plans from "Create new
// pages", batches started before this existed) -> the project unchanged.
export function withGenerationOptions(project, options) {
  if (!project || !options || typeof options !== 'object') return project;
  const out = { ...project };
  for (const key of OPTION_FIELDS) if (key in options) out[key] = options[key];
  return out;
}

// Saves a snapshot on a plan or campaign row. A database without the column
// (migration in supabase/schema.sql not run yet) is logged, and the batch
// follows the project's current settings, as before.
export async function saveGenerationOptions(table, id, options, { db = supabase, logTag = '[pseo:generation-options]' } = {}) {
  const { error } = await db.from(table).update({ generation_options: options }).eq('id', id);
  if (error) {
    const why = error.code === 'PGRST204' ? 'the generation_options column is missing: run the migration in supabase/schema.sql' : error.message;
    console.warn(`${logTag} model/preferences snapshot not saved on ${table} ${id} (${why}) — the batch follows the project's current settings`);
  }
  return { error: error || null };
}

// The snapshot of the plan a page belongs to, or null (none, or the column is
// missing). Used when a single page of a batch is retried.
export async function loadPlanGenerationOptions(planId, { db = supabase } = {}) {
  if (!planId) return null;
  const { data, error } = await db.from('lpb_pseo_plans').select('generation_options').eq('id', planId).maybeSingle();
  return error ? null : data?.generation_options || null;
}
