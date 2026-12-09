import Field from '../ui/Field.jsx';
import { splitTypedKeywords } from '../../lib/keywordSplit.js';

// The keyword box of "Create new pages" and Setup. Typed keywords are always
// used exactly as written: split on new lines, commas and semicolons with the
// same rule the server uses (src/lib/keywordSplit.js = server/pseo/keywordSplit.js),
// and shown below the box so the user sees the split before creating.
// "Also let AI suggest more keywords" only adds AI keywords on top; an empty
// box lets the AI find keywords from the site.
export function countTypedKeywords(text) {
  return splitTypedKeywords(text).length;
}

// True when the AI plans keywords (and the page count applies): an empty box,
// or extra AI suggestions on top of the typed keywords.
export function aiPlansKeywords(text, aiSuggest) {
  return !countTypedKeywords(text) || Boolean(aiSuggest);
}

export default function KeywordsInput({ value, onChange, aiSuggest, onAiSuggestChange, disabled = false, max = 20 }) {
  const keywords = splitTypedKeywords(value);
  const count = keywords.length;
  const helper = count
    ? `Each keyword is used exactly as you typed it (one page each, up to ${max}); only the page address is made URL-safe.${aiSuggest ? ' The AI adds more keywords on top, never changing yours.' : ''} You review them before anything is generated.`
    : 'Separate keywords with new lines, commas or semicolons. Each is used exactly as you type it. Leave empty to let the AI find keywords from your site.';
  return (
    <div>
      <Field as="textarea" rows={4} label="Keywords (optional)" placeholder={'lead generation for steel suppliers\n3-phase motor price in Pune'} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} helperText={helper} />
      {count > 0 && (
        <p className="text-xs text-gray-600 mt-1.5 break-words" data-testid="typed-keywords">
          <span className="font-semibold">
            {count} keyword{count === 1 ? '' : 's'}:
          </span>{' '}
          {keywords.join(' | ')}
        </p>
      )}
      <label className="flex items-center gap-2 text-sm text-gray-700 mt-2">
        <input type="checkbox" checked={aiSuggest} onChange={(e) => onAiSuggestChange(e.target.checked)} disabled={disabled} className="rounded border-gray-300" />
        Also let AI suggest more keywords
      </label>
      {count > max && <p className="text-xs text-danger mt-1">At most {max} keywords here. Use Automated pages for more.</p>}
    </div>
  );
}
