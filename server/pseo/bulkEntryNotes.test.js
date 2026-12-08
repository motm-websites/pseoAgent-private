import test from 'node:test';
import assert from 'node:assert/strict';
import { needsNotes, enrichEntryWithNotes } from './bulkEntryNotes.js';
import { processEntriesSequentially } from './autoRunner.js';

const project = { id: 'p1', company_name: 'MOTM', source_url: 'https://motm.tech', ai_provider: 'openai', ai_model: null };

test('needsNotes: only entries with no notes and no generated content', () => {
  assert.equal(needsNotes({ keyword: 'x' }), true);
  assert.equal(needsNotes({ keyword: 'x', seo_notes: 'a' }), false);
  assert.equal(needsNotes({ keyword: 'x', generated_content: {} }), false);
});

test('enrichEntryWithNotes adds and saves notes, keeps the keyword and any given topic/page type', async () => {
  const saved = [];
  let prompt = '';
  const deps = {
    loadCompanyData: async () => ({ services: ['lead generation'] }),
    generateTextImpl: async (args) => {
      prompt = args.prompt;
      assert.equal(args.provider, 'openai');
      return '```json\n{"topic":"AI topic","page_type":"Guide","seo_notes":"s","geo_notes":"g","aeo_notes":"a"}\n```';
    },
    saveFields: async (id, f) => saved.push([id, f]),
  };
  const out = await enrichEntryWithNotes({ project, entry: { id: 'e1', keyword: 'marketing to sales handoff', topic: 'Given topic' }, deps });
  assert.equal(out.keyword, 'marketing to sales handoff');
  assert.equal(out.topic, 'Given topic');
  assert.equal(out.page_type, 'guide');
  assert.deepEqual(saved, [['e1', { seo_notes: 's', geo_notes: 'g', aeo_notes: 'a', page_type: 'guide' }]]);
  assert.match(prompt, /lead generation/);
});

test('enrichEntryWithNotes never throws and leaves the entry as it was on failure', async () => {
  const entry = { id: 'e2', keyword: 'k' };
  const out = await enrichEntryWithNotes({ project, entry, deps: { loadCompanyData: async () => null, generateTextImpl: async () => { throw new Error('down'); } } });
  assert.equal(out, entry);
});

test('bulk runs add notes before generating; normal runs do not', async () => {
  for (const continueOnFailure of [true, false]) {
    const store = new Map([['e1', { id: 'e1', keyword: 'k', generation_status: 'queued' }]]);
    let generatedWith = null;
    const deps = {
      fetchEntry: async (id) => store.get(id),
      setEntryStatus: async (id, s) => (store.get(id).generation_status = s),
      enrichEntry: async ({ entry }) => ({ ...entry, seo_notes: 'added' }),
      getContentForEntry: async ({ entry }) => (generatedWith = entry),
      publishEntry: async () => ({ live: true }),
    };
    await processEntriesSequentially({ project: { id: `pn-${continueOnFailure}` }, entries: [...store.values()], logTag: '[t]', deps, continueOnFailure });
    assert.equal(generatedWith.seo_notes, continueOnFailure ? 'added' : undefined);
  }
});
