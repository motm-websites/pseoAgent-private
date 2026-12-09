import Field from '../ui/Field.jsx';

// The keyword box of "Create new pages" and Setup. Typed keywords are used
// exactly as written, one per line: the server stores each as the page's exact
// keyword (H1, title start, focus keyword), and only its URL is made
// URL-safe. The AI plans keywords only when the box is empty, or when "Let AI
// suggest keywords" is ticked (then the text is a topic for the AI).
export function countTypedKeywords(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => line.trim()).length;
}

// True when the AI will plan the keywords (and the page count applies).
export function aiPlansKeywords(text, aiSuggest) {
  return !countTypedKeywords(text) || aiSuggest;
}

export default function KeywordsInput({ value, onChange, aiSuggest, onAiSuggestChange, disabled = false, max = 20 }) {
  const count = countTypedKeywords(value);
  const helper = aiSuggest
    ? 'The AI uses what you typed as a topic and suggests keywords from it. You review them before anything is generated.'
    : count
      ? `${count} keyword${count === 1 ? '' : 's'}, used exactly as you typed them (one page each, up to ${max}). Only the page address is made URL-safe. You review them before anything is generated.`
      : 'One keyword per line. Each is used exactly as you type it. Leave empty to let the AI find keywords from your site.';
  return (
    <div>
      <Field as="textarea" rows={4} label="Keywords (optional)" placeholder={'lead generation for steel suppliers\n3-phase motor price in Pune'} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} helperText={helper} />
      <label className="flex items-center gap-2 text-sm text-gray-700 mt-2">
        <input type="checkbox" checked={aiSuggest} onChange={(e) => onAiSuggestChange(e.target.checked)} disabled={disabled} className="rounded border-gray-300" />
        Let AI suggest keywords
      </label>
      {count > max && !aiSuggest && <p className="text-xs text-danger mt-1">At most {max} keywords here. Use Automated pages for more.</p>}
    </div>
  );
}
