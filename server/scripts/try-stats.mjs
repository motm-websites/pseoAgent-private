// Manual check, real API calls (costs money): blocklist -> search -> verify,
// printing what was kept and what was dropped at each stage, and why.
// Not a test — the name and folder keep `node --test` from picking it up.
//
//   node scripts/try-stats.mjs "<keyword>" [country] [--site=https://client.example] [--block=a.com,b.com] [--max-uses=3]
//
// Reads OPENAI_API_KEY (and optional OPENAI_MODEL, SERPAPI_API_KEY) from
// server/.env or the environment. Without SERPAPI_API_KEY the blocklist
// has no "pages ranking for the keyword" part, and says so.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { searchStats, buildBlockedDomains } from '../lib/statsSearch.js';
import { verifyStats } from '../lib/statsVerify.js';
import { researchCompetitors } from '../pseo/competitorResearch.js';

dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env') });

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const [keyword, country] = args.filter((a) => !a.startsWith('--'));
if (!keyword) {
  console.error('Usage: node scripts/try-stats.mjs "<keyword>" [country] [--site=https://client.example] [--block=a.com,b.com] [--max-uses=3]');
  process.exit(1);
}
const maxUses = Number(flag('max-uses')) || 3;
const started = Date.now();

// 1. Blocklist
let serpResults = null;
if (process.env.SERPAPI_API_KEY) {
  serpResults = await researchCompetitors(keyword);
} else {
  console.log('\n(SERPAPI_API_KEY not set — the blocklist has no "ranking competitor" domains for this run)');
}
const blockedDomains = [
  ...buildBlockedDomains({ keyword, project: flag('site') ? { source_url: flag('site') } : null, serpResults }),
  ...(flag('block') ? flag('block').split(',') : []),
];

// 2. Search
const { stats: found, sources, raw } = await searchStats({ keyword, country, provider: 'openai', blockedDomains, maxUses });

// 3. Verify against the source pages
const { stats, dropped: verifyDropped } = await verifyStats({ stats: found, keyword });

console.log(`\n=== "${keyword}"${country ? ` (${country})` : ''} — ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(`Search: ${raw.usage.searches} search(es), ${sources.length} sources, ${raw.citations.length} citations, ${found.length} stat(s) passed the search checks, ${raw.dropped.length} dropped there`);
console.log(`Verify: ${stats.length} kept, ${verifyDropped.length} dropped`);

console.log(`\nKEPT (${stats.length}):`);
for (const s of stats) {
  console.log(`\n[${s.id}] ${s.value} — ${s.label}`);
  console.log(`     "${s.sentence}"`);
  console.log(`     ${s.sourceTitle || '(no title)'} | ${s.publishedDate || 'no date'}`);
  console.log(`     ${s.sourceUrl}`);
}

const allDropped = [...raw.dropped.map((d) => ({ stage: 'search', ...d })), ...verifyDropped.map((d) => ({ stage: 'verify', ...d }))];
console.log(`\nDROPPED (${allDropped.length}):`);
for (const d of allDropped) console.log(`  - [${d.stage}] ${d.reason}: ${d.value || '?'} — ${d.sourceUrl || 'no url'}`);
if (raw.searchErrors.length) console.log(`\nSearch errors: ${raw.searchErrors.join(', ')}`);
console.log(`\nBlocked domains sent (${raw.blockedDomains.length}): ${raw.blockedDomains.join(', ')}`);
