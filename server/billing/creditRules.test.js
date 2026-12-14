import test from 'node:test';
import assert from 'node:assert/strict';
import { pageComponents, creditsForComponents, pageCredits, deliveredComponents, packCredits } from './creditRules.js';

const project = (prefs) => ({ content_preferences: prefs });

test('the five page types from the credit sheet: 10 / 12 / 14 / 19 / 24', () => {
  const totals = [
    { toc: false, sticky_cta: false, interactive_cta: false, images: 0 },
    { toc: true, sticky_cta: false, interactive_cta: false, images: 0 },
    { toc: true, sticky_cta: true, interactive_cta: false, images: 0 },
    { toc: true, sticky_cta: true, interactive_cta: false, images: 1 },
    { toc: true, sticky_cta: true, interactive_cta: false, images: 2 },
  ].map((c) => creditsForComponents(c).total);
  assert.deepEqual(totals, [10, 12, 14, 19, 24]);
});

test('default preferences (no settings) = content only, 10 credits; the standard end CTA is free', () => {
  assert.deepEqual(pageCredits(project(null)), { total: 10, breakdown: [{ component: 'content', label: 'Content', credits: 10 }] });
  assert.equal(pageCredits(project({ cta: { placement: 'end' } })).total, 10);
});

test('preferences map to components: TOC left/right, sticky = floating or below-TOC, interactive, images', () => {
  assert.deepEqual(pageComponents(project({ toc: { placement: 'left' }, cta: { placement: 'below-toc', mode: 'interactive' }, images: { mode: 'custom', count: 2 } })), { toc: true, sticky_cta: true, interactive_cta: true, stats: false, graphs: false, images: 2 });
  assert.deepEqual(pageComponents(project({ toc: { placement: 'right' }, cta: { placement: 'floating' } })), { toc: true, sticky_cta: true, interactive_cta: false, stats: false, graphs: false, images: 0 });
  assert.deepEqual(pageComponents(project({ images: { mode: 'none', count: 0 } })), { toc: false, sticky_cta: false, interactive_cta: false, stats: false, graphs: false, images: 0 });
});

test('sticky CTA and interactive CTA add up: TOC + both = 19; everything = 29', () => {
  assert.equal(pageCredits(project({ toc: { placement: 'left' }, cta: { placement: 'floating', mode: 'interactive' } })).total, 19);
  assert.equal(pageCredits(project({ toc: { placement: 'left' }, cta: { placement: 'floating', mode: 'interactive' }, images: { mode: 'custom', count: 2 } })).total, 29);
});

test('images: at most 2 are billed for now (3 or 4 selected = 2 images of credits)', () => {
  assert.equal(pageComponents(project({ images: { mode: 'custom', count: 4 } })).images, 2);
  assert.equal(creditsForComponents({ images: 4 }).total, 20);
});

test('admin-changed credit values are used (e.g. TOC 3)', () => {
  assert.equal(creditsForComponents({ toc: true }, { content: 10, toc: 3, sticky_cta: 2, interactive_cta: 5, image: 5 }).total, 13);
});

test('final charge counts only what was delivered: a failed image or missing interactive questions are not charged', () => {
  const requested = { toc: true, sticky_cta: true, interactive_cta: true, images: 2 };
  assert.deepEqual(deliveredComponents(requested, { images: [{}], cta: { interactive: null } }), { toc: true, sticky_cta: true, interactive_cta: false, stats: false, graphs: false, images: 1 });
  assert.equal(creditsForComponents(deliveredComponents(requested, { images: [{}, {}], cta: { interactive: { questions: [{}] } } })).total, 29);
  assert.equal(deliveredComponents({ images: 1 }, { images: [{}, {}, {}] }).images, 1, 'never more than requested');
});

test('packs: ₹1,000 at ₹10 per credit = 100 credits, plus bonus', () => {
  assert.equal(packCredits({ price_inr: 1000 }, 10), 100);
  assert.equal(packCredits({ price_inr: 5000, bonus_credits: 50 }, 10), 550);
});
