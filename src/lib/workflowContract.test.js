// Run: node --test src/lib/workflowContract.test.js (from the project root)
//
// Source-level contract for the required step order:
//   Setup (connection verified) → Content Preferences → Keyword review →
//   Finalize (the only action that starts generation).
// There is no browser test runner in this project, so these checks read the
// real page/route sources and assert the transitions and the absence of any
// generation trigger outside "Finalize Keywords".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const setup = read('src/pages/PseoAgentSetup.jsx');
const prefs = read('src/pages/PseoAgentPreferences.jsx');
// The preferences form + save, shared with "Automated pages".
const prefsForm = read('src/components/pseo-agent/ContentPreferencesForm.jsx');
const review = read('src/pages/PseoAgentReview.jsx');
const app = read('src/App.jsx');
const routes = read('server/pseo/pseoRoutes.js');

function between(src, start, end) {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `missing: ${start}`);
  const j = src.indexOf(end, i + start.length);
  return src.slice(i, j === -1 ? undefined : j);
}

test('Setup: only after a successful (awaited) Analyze & Run does it navigate — to Content Preferences, not review/run', () => {
  const submit = between(setup, 'const result = await analyzeAndRunPseo(', '} catch (err) {');
  assert.match(submit, /navigate\(`\/projects\/\$\{result\.project\.id\}\/preferences`/);
  assert.doesNotMatch(setup, /navigate\(`\/projects\/\$\{result\.project\.id\}\/review`/);
  const failure = between(setup, '} catch (err) {', '\n  }\n');
  assert.doesNotMatch(failure, /navigate\(/, 'a failed verification never navigates');
  assert.match(failure, /setConnectionState\('failed'\)/);
  assert.doesNotMatch(setup, /wordCount|WORD_COUNT/, 'word count moved to Content Preferences');
});

test('Add New Page (existing project): new keyword batch opens Content Preferences, then keyword review', () => {
  const addPages = read('src/pages/PseoAgentAddPages.jsx');
  const submit = between(addPages, 'const result = await planNextPseoBatch(', '} catch (err) {');
  assert.match(submit, /navigate\(`\/projects\/\$\{projectId\}\/preferences`/);
  assert.doesNotMatch(addPages, /navigate\(`\/projects\/\$\{projectId\}\/review`/);
});

test('Content Preferences: route registered; Continue saves then opens keyword review; never starts generation', () => {
  assert.match(app, /path="\/projects\/:id\/preferences"/);
  const cont = between(prefs, 'async function handleContinue()', '\n  }\n');
  // Continue saves (the shared hook's save()), and only then opens the review.
  assert.match(cont, /await prefs\.save\(\)/);
  assert.ok(cont.indexOf('prefs.save()') < cont.indexOf('navigate('), 'saved before navigating');
  assert.match(cont, /navigate\(`\/projects\/\$\{projectId\}\/review`, \{ state: location\.state/);
  const save = between(prefsForm, 'async function save()', '\n  }\n');
  assert.match(save, /await saveContentPreferences\(projectId, value\)/);
  for (const src of [prefs, prefsForm]) assert.doesNotMatch(src, /finalizeKeywordsPseo|resumeAutoRunPseo|publishPseoEntry|regeneratePseoEntry/);
});

test('Keyword review: the only page that starts generation (Finalize Keywords); links back to preferences', () => {
  assert.match(review, /await finalizeKeywordsPseo\(\{ projectId, planId: plan\.id, entryIds: \[\.\.\.selectedIds\] \}\)/);
  assert.match(review, /to=\{`\/projects\/\$\{projectId\}\/preferences`\}/);
});

test('Backend: saving preferences never starts a run; analyze-and-run plans keywords without generating', () => {
  const save = between(routes, 'async function handleSaveContentPreferences(req, res)', '\nrouter.put(');
  assert.doesNotMatch(save, /startResumeRun|startAutoRun|publishEntry|getContentForEntry/);
  // `project` (3rd arg) also enforces the data-backed stats option server-side.
  assert.match(save, /checkPreferencesSupported\(result\.value, method(, project)?\)/, 'publishing-method support enforced server-side');
  const finalize = between(routes, "router.post('/finalize-keywords'", '\n});\n');
  assert.match(finalize, /startResumeRun\(\{ project \}\)/);
  assert.match(finalize, /A run is already in progress for this project/, 'a repeated finalize cannot start a second run');
});
