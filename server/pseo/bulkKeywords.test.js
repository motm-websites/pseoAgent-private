import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  cleanKeyword,
  parseKeywordFile,
  dedupeKeywords,
  templateWarnings,
  researchKeywords,
  checkRelevance,
  validateBulkStartKeywords,
  MAX_BULK_KEYWORDS,
} from './bulkKeywords.js';

test('cleanKeyword strips bullets, numbering and quotes', () => {
  assert.equal(cleanKeyword('  1. plumber in pune '), 'plumber in pune');
  assert.equal(cleanKeyword('• "seo audit"'), 'seo audit');
  assert.equal(cleanKeyword('- emergency  plumber'), 'emergency plumber');
  assert.equal(cleanKeyword('3) leak repair cost'), 'leak repair cost');
});

test('CSV with a keyword header uses that column, topic and page type', async () => {
  const csv = 'Topic,Keyword,Page Type\nCosts,boiler repair cost,guide\n,boiler service,\n';
  const { candidates } = await parseKeywordFile({ buffer: Buffer.from(csv), filename: 'k.csv' });
  assert.deepEqual(candidates, [
    { keyword: 'boiler repair cost', topic: 'Costs', page_type: 'guide', exact: true },
    { keyword: 'boiler service', topic: null, page_type: null, exact: true },
  ]);
});

test('CSV without a header: every row is a keyword, first column', async () => {
  const { candidates } = await parseKeywordFile({ buffer: Buffer.from('﻿roof repair\nroof leak fix\n'), filename: 'K.CSV' });
  assert.deepEqual(candidates.map((c) => c.keyword), ['roof repair', 'roof leak fix']);
});

test('TXT: one keyword per line exactly as written (a comma is part of it), list markers stripped, paragraphs skipped', async () => {
  const txt = 'Keywords\n- solar panel cost\n2. solar installer near me\nplumber, pune\n3-phase motor price\n\nThis is a long sentence that explains what the company does and is definitely not a keyword at all.\n';
  const { candidates, warnings } = await parseKeywordFile({ buffer: Buffer.from(txt), filename: 'k.txt' });
  assert.deepEqual(candidates.map((c) => c.keyword), ['solar panel cost', 'solar installer near me', 'plumber, pune', '3-phase motor price']);
  assert.ok(candidates.every((c) => c.exact === true), 'uploaded keywords are used exactly');
  assert.equal(warnings.length, 1);
});

async function makeXlsx(rows) {
  const zip = new JSZip();
  const shared = [];
  const sIdx = (v) => {
    let i = shared.indexOf(v);
    if (i === -1) i = shared.push(v) - 1;
    return i;
  };
  const sheetRows = rows
    .map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => `<c r="${String.fromCharCode(65 + ci)}${ri + 1}" t="s"><v>${sIdx(v)}</v></c>`).join('')}</row>`)
    .join('');
  zip.file('xl/workbook.xml', '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file('xl/sharedStrings.xml', `<sst>${shared.map((s) => `<si><t>${s}</t></si>`).join('')}</sst>`);
  zip.file('xl/worksheets/sheet1.xml', `<worksheet><sheetData>${sheetRows}<row r="${rows.length + 1}"><c r="A${rows.length + 1}" t="inlineStr"><is><t>inline keyword</t></is></c></row></sheetData></worksheet>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('XLSX: reads the first sheet, shared and inline strings', async () => {
  const buffer = await makeXlsx([['Keyword', 'Topic'], ['tile cleaning', 'Cleaning'], ['grout repair', '']]);
  const { candidates } = await parseKeywordFile({ buffer, filename: 'k.xlsx' });
  assert.deepEqual(candidates.map((c) => c.keyword), ['tile cleaning', 'grout repair', 'inline keyword']);
  assert.equal(candidates[0].topic, 'Cleaning');
});

test('unsupported and empty files give a clear error', async () => {
  await assert.rejects(parseKeywordFile({ buffer: Buffer.from('x'), filename: 'k.xls' }), /save it as \.xlsx/);
  await assert.rejects(parseKeywordFile({ buffer: Buffer.from('x'), filename: 'k.pdf' }), /aren't supported/);
  await assert.rejects(parseKeywordFile({ buffer: Buffer.from('keyword\n'), filename: 'k.csv' }), /The file is empty/); // header row only
});

test('SCRUM-155/164: JSON is refused; a blank Excel workbook is refused as empty', async () => {
  await assert.rejects(parseKeywordFile({ buffer: Buffer.from('{"k":1}'), filename: 'k.json' }), /"\.json" files aren't supported/);
  const zip = new JSZip();
  zip.file('xl/workbook.xml', '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file('xl/worksheets/sheet1.xml', '<worksheet><sheetData/></worksheet>');
  const blank = await zip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(parseKeywordFile({ buffer: blank, filename: 'blank.xlsx' }), /The file is empty/);
  await assert.rejects(parseKeywordFile({ buffer: Buffer.from('\n\n , \n'), filename: 'blank.csv' }), /The file is empty/);
});

test('dedupe removes only exact duplicates (and same-address ones); filler-word / word-order near-duplicates are kept and flagged', () => {
  const { kept, removed } = dedupeKeywords(
    [
      { keyword: 'plumber in pune' },
      { keyword: 'Plumber in Pune' },
      { keyword: 'best plumber pune' },
      { keyword: 'pune plumbers' },
      { keyword: 'plumber in mumbai' },
      { keyword: 'leak repair cost' },
      { keyword: 'plumber, in pune' },
      { keyword: 'leak repair costs' },
    ],
    ['Leak Repair Cost']
  );
  assert.deepEqual(kept.map((k) => k.keyword), ['plumber in pune', 'best plumber pune', 'pune plumbers', 'plumber in mumbai', 'leak repair costs']);
  assert.deepEqual(kept.map((k) => k.flag?.reason || null), [null, 'near-duplicate', 'near-duplicate', null, 'similar-in-project']);
  assert.equal(kept[1].flag.similarTo, 'plumber in pune');
  assert.deepEqual(removed.map((r) => [r.keyword, r.reason]), [
    ['Plumber in Pune', 'duplicate'],
    ['leak repair cost', 'already-in-project'],
    ['plumber, in pune', 'same-url'],
  ]);
});

test('template warning when many keywords differ by one word', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ keyword: `plumber in city${i}` }));
  const w = templateWarnings(items);
  assert.equal(w.length, 1);
  assert.match(w[0], /12 keywords follow the same pattern "plumber in \*"/);
  assert.deepEqual(templateWarnings(items.slice(0, 5)), []);
});

const site = { companyName: 'Acme Plumbing', liveUrl: 'https://acme.example', companyData: 'Plumbing in Pune', scrapedText: '' };

function fakeResponses(batches) {
  let call = 0;
  const seen = [];
  const impl = async (params) => {
    seen.push(params);
    const kws = batches[call++] || [];
    return {
      output: [
        { type: 'web_search_call', status: 'completed', action: { type: 'search' } },
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ keywords: kws.map((k) => ({ keyword: k, topic: 't', page_type: 'guide', why: 'w' })) }) }] },
      ],
      usage: {},
    };
  };
  return { impl, seen };
}

test('research: dedupes, tops up when short, and reports web search use', async () => {
  const { impl, seen } = fakeResponses([
    ['drain cleaning', 'Drain Cleaning', 'water heater repair'],
    ['pipe leak detection', 'bathroom remodel plumbing'],
  ]);
  const r = await researchKeywords({ site, count: 4, existingKeywords: ['water heater repair'], aiConfig: { provider: 'openai', model: null }, responsesImpl: impl });
  assert.deepEqual(r.keywords.map((k) => k.keyword), ['drain cleaning', 'pipe leak detection', 'bathroom remodel plumbing']);
  assert.equal(r.webSearchUsed, true);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[0].tools, [{ type: 'web_search' }]);
  assert.match(seen[1].instructions, /- drain cleaning/);
});

test('research: falls back to no web search with a clear warning', async () => {
  const responsesImpl = async () => {
    throw new Error('web search unavailable');
  };
  const generateTextImpl = async () => JSON.stringify({ keywords: [{ keyword: 'drain cleaning' }] });
  const r = await researchKeywords({ site, count: 1, responsesImpl, generateTextImpl });
  assert.equal(r.webSearchUsed, false);
  assert.deepEqual(r.keywords.map((k) => k.keyword), ['drain cleaning']);
  assert.match(r.warnings[0], /Web search was not available/);
});

test('relevance: scores items and flags low ones; failure leaves them unscored', async () => {
  const items = [{ keyword: 'drain cleaning' }, { keyword: 'car insurance' }];
  const ok = await checkRelevance({ site, items, generateTextImpl: async () => '```json\n{"scores":[{"n":1,"score":9},{"n":2,"score":1,"note":"different business"}]}\n```' });
  assert.deepEqual(ok.items.map((i) => i.relevance), [9, 1]);
  assert.equal(ok.items[1].relevanceNote, 'different business');
  assert.match(ok.warnings[0], /1 keyword\(s\) may not fit/);

  const bad = await checkRelevance({ site, items, generateTextImpl: async () => { throw new Error('down'); } });
  assert.deepEqual(bad.items.map((i) => i.relevance), [null, null]);
  assert.match(bad.warnings[0], /could not run/);
});

test('start validation: limits, cleaning and page types', () => {
  assert.equal(validateBulkStartKeywords([]).ok, false);
  assert.equal(validateBulkStartKeywords(Array.from({ length: MAX_BULK_KEYWORDS + 1 }, (_, i) => `k${i}`)).ok, false);
  const r = validateBulkStartKeywords(['  a keyword ', { keyword: 'b keyword', topic: 'T', page_type: 'Guide' }, { keyword: 'c', page_type: 'weird' }, '']);
  assert.deepEqual(r.items, [
    { keyword: 'a keyword', topic: null, page_type: null, exact: true },
    { keyword: 'b keyword', topic: 'T', page_type: 'guide', exact: true },
    { keyword: 'c', topic: null, page_type: null, exact: true },
  ]);
  // Only an untouched AI-researched keyword is not exact.
  assert.equal(validateBulkStartKeywords([{ keyword: 'ai keyword', exact: false }]).items[0].exact, false);
});
