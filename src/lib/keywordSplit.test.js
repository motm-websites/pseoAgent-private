// Run: node --test src/lib/keywordSplit.test.js (from the project root)
// The keyword box's live count (KeywordsInput.jsx) must match what the server
// saves: same rule, and this copy must stay identical to the server's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { splitTypedKeywords } from './keywordSplit.js';

test('split on new lines, commas and semicolons; trimmed; blanks skipped', () => {
  assert.deepEqual(splitTypedKeywords('a keyword'), ['a keyword']);
  assert.deepEqual(splitTypedKeywords('a, b; c\nd'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(splitTypedKeywords('\n\n  iPhone repair  ,\r\n\r\n  3-phase motor ; ,\n'), ['iPhone repair', '3-phase motor']);
  assert.equal(splitTypedKeywords(Array.from({ length: 10 }, (_, i) => `kw ${i}`).join(', ')).length, 10);
  assert.deepEqual(splitTypedKeywords(''), []);
});

test('identical to server/pseo/keywordSplit.js', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(read('./keywordSplit.js'), read('../../server/pseo/keywordSplit.js'));
});
