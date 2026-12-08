import test from 'node:test';
import assert from 'node:assert/strict';
import { needsNotes, enrichEntryWithNotes } from './bulkEntryNotes.js';

const project = { id: 'p1', company_name: 'MOTM', source_url: 'https://motm.tech', ai_provider: 'openai', ai_model: null };

test('needsNotes: entries without planner notes, including ones regenerated later', () => {
  assert.equal(needsNotes({ keyword: 'x' }), true);
  assert.equal(needsNotes({ keyword: 'x', generated_content: {} }), true);
  assert.equal(needsNotes({ keyword: 'x', seo_notes: 'a' }), false);
});

test('enrichEntryWithNotes adds and saves notes, keeps the keyword and any given topic/page type', async () => {
  const saved = [];
  let prompt = '';
  const deps = {
    generateTextImpl: async (args) => {
      prompt = args.prompt;
      assert.equal(args.provider, 'openai');
      return '```json\n{"topic":"AI topic","page_type":"Guide","seo_notes":"s","geo_notes":"g","aeo_notes":"a"}\n```';
    },
    saveFields: async (id, f) => saved.push([id, f]),
  };
  const out = await enrichEntryWithNotes({ project, entry: { id: 'e1', keyword: 'marketing to sales handoff', topic: 'Given topic' }, companyData: '{"services":["lead generation"]}', deps });
  assert.equal(out.keyword, 'marketing to sales handoff');
  assert.equal(out.topic, 'Given topic');
  assert.equal(out.page_type, 'guide');
  assert.deepEqual(saved, [['e1', { seo_notes: 's', geo_notes: 'g', aeo_notes: 'a', page_type: 'guide' }]]);
  assert.match(prompt, /lead generation/);
});

test('enrichEntryWithNotes never throws and leaves the entry as it was on failure', async () => {
  const entry = { id: 'e2', keyword: 'k' };
  const out = await enrichEntryWithNotes({ project, entry, deps: { generateTextImpl: async () => { throw new Error('down'); } } });
  assert.equal(out, entry);
});

test('an entry that already has notes is returned as is, with no AI call', async () => {
  const entry = { id: 'e3', keyword: 'k', seo_notes: 'planner' };
  const out = await enrichEntryWithNotes({ project, entry, deps: { generateTextImpl: async () => assert.fail('no call expected') } });
  assert.equal(out, entry);
});
