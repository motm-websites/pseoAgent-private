import test from 'node:test';
import assert from 'node:assert/strict';
import { hasNonLatinScript, htmlHasNonLatinScript, unexpectedNonLatinWords, toInternationalNumbers, formatInternational } from './englishText.js';

test('hasNonLatinScript: any non-Latin letter; accented Latin, digits and ₹ are fine', () => {
  for (const t of ['MSME सेक्टर', 'தமிழ்', 'বাংলা', 'العربية', '中文', 'Ελληνικά']) assert.equal(hasNonLatinScript(t), true, t);
  for (const t of ['plain English', 'café résumé', '₹ 5 crore', '57% (2023-24)', '', null]) assert.equal(hasNonLatinScript(t), false, String(t));
});

test('htmlHasNonLatinScript: ignores tags and attributes', () => {
  assert.equal(htmlHasNonLatinScript('<p data-x="x">English only</p>'), false);
  assert.equal(htmlHasNonLatinScript('<p>Scheme: प्रधानमंत्री</p>'), true);
});

test('allowed words: non-Latin words found exactly in the company data are allowed; anything else is not', () => {
  const companyData = 'Acme Udyam (उद्यम) helps MSMEs register under the सरल scheme.';
  assert.deepEqual(unexpectedNonLatinWords('Register on उद्यम via the सरल scheme.', companyData), []);
  assert.deepEqual(unexpectedNonLatinWords('Register on उद्यम today, भारत grows.', companyData), ['भारत'], 'a word not in the company data');
  assert.deepEqual(unexpectedNonLatinWords('Try उद्यमी now.', companyData), ['उद्यमी'], 'a longer word that merely contains an allowed one');
  assert.equal(htmlHasNonLatinScript('<p>Brand: उद्यम</p>', { allowedText: companyData }), false);
  assert.equal(htmlHasNonLatinScript('<p>Brand: उद्यम</p>'), true, 'without company data nothing is allowed');
});

test('toInternationalNumbers: lakh / crore / lakh crore and Indian digit grouping', () => {
  const cases = {
    '1.14 lakh MSMEs': '114,000 MSMEs',
    '7.64 lakh': '764,000',
    '6.5 crore units': '65 million units',
    '25 crore': '250 million',
    '1,200 crore': '12 billion',
    'Rs. 6.14 lakh crore (US$ 74.1 billion)': 'Rs. 6.14 trillion (US$ 74.1 billion)',
    '₹20 lakh crore+': '₹20 trillion+',
    '12 cr': '120 million',
    '3 lakhs': '300,000',
    'turnover of 1,00,000 and 12,34,56,789': 'turnover of 100,000 and 123,456,789',
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(toInternationalNumbers(input), expected, input);
});

test('toInternationalNumbers: leaves everything else untouched', () => {
  for (const t of ['grew 57% in 2023-24', '1,234,567 units', 'US$ 74.1 billion', 'Sector 62, Noida', '<a href="/x">x</a>']) assert.equal(toInternationalNumbers(t), t);
  assert.equal(formatInternational(999_999), '999,999');
  assert.equal(formatInternational(1_500_000), '1.5 million');
});

test('Greek letters used as science symbols are English text (Q = UAΔT, ΔP, μm, η)', () => {
  for (const t of ['<p>Use Q = UAΔT to size the jacket.</p>', '<p>A ΔT of 20 °C and ΔP across the coil</p>', '<p>Filters down to 5 μm with η above 0.9 and ρ of 1,050 kg/m³.</p>']) {
    assert.equal(htmlHasNonLatinScript(t), false, t);
  }
  // real Greek words, and other scripts, still fail
  assert.equal(htmlHasNonLatinScript('<p>Ελληνικά κείμενο</p>'), true);
  assert.equal(htmlHasNonLatinScript('<p>ΔT and रिएक्टर</p>'), true);
});
