-- Content type for "Automated pages" (server/pseo/contentTypes.js).
-- Run in the Supabase SQL editor BEFORE merging feat/automated-pages-content-type.
-- Safe to run twice.
--
-- One value per page: educational | aeo | geo | pillar | commercial |
-- industry | location | comparison | glossary, or 'mixed' (the AI picks the
-- type when the page is generated, then saves it here). null = no type: the
-- page is made exactly as before (every "Create new pages" page).
-- Daily drip campaigns need no column: their pages are created up front.
alter table lpb_pseo_entries add column if not exists content_type text;
