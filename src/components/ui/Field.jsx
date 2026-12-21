const CONTROL_CLASSES =
  'w-full rounded-lg border-gray-300 text-sm text-gray-900 placeholder:text-gray-400 shadow-sm transition-shadow focus:border-accent focus:ring-accent disabled:bg-gray-50 disabled:text-gray-400';

// Labeled input/textarea/select with optional helper text — replaces
// repeated <label>+<input> blocks. `as="textarea"` renders a <textarea>,
// `as="select"` renders a <select> (pass <option> elements as children);
// everything else (value, onChange, placeholder, rows, required, disabled,
// ...) passes straight through to the underlying control. `required` adds a
// small accent asterisk next to the label — presentation only, the actual
// `required` attribute still passes through to the control itself.
//
// `secret` — for API keys, tokens and app passwords in connection forms.
// Rendered as a MASKED TEXT input, not type="password": browsers ignore
// autocomplete="off" on password inputs and fill the user's saved login
// (email into the field above, password here). With no password input on
// the page, the password manager never treats the form as a login.
// `noAutofill` — same no-autofill attributes for plain fields (usernames,
// key IDs) next to a secret.
const NO_AUTOFILL_PROPS = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-lpignore': 'true',
  'data-1p-ignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
};

export default function Field({ label, required, helperText, as = 'input', className = '', secret = false, noAutofill = false, style, ...props }) {
  const Control = as === 'textarea' ? 'textarea' : as === 'select' ? 'select' : 'input';
  if (secret || noAutofill) {
    props = { ...props, ...NO_AUTOFILL_PROPS };
    if (!props.name || /user|email|login|pass/i.test(props.name)) props.name = `qs-field-${String(label || 'value').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  }
  if (secret && as === 'input') {
    props = { ...props, type: 'text' };
    style = { ...style, WebkitTextSecurity: 'disc', textSecurity: 'disc' };
  }
  return (
    <label className="block">
      {label && (
        <span className="flex items-baseline gap-1 text-sm font-medium text-gray-700 mb-1.5">
          {label}
          {required && <span className="text-accent">*</span>}
        </span>
      )}
      <Control required={required} className={`${CONTROL_CLASSES} ${className}`} style={style} {...props} />
      {helperText && <span className="block text-xs text-gray-400 mt-1.5 leading-relaxed">{helperText}</span>}
    </label>
  );
}
