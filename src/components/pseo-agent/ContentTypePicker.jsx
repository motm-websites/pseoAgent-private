import { useState } from 'react';
import { Check, LayoutTemplate } from 'lucide-react';
import Modal from '../ui/Modal.jsx';
import Button from '../ui/Button.jsx';
import Alert from '../ui/Alert.jsx';

// "Automated pages": the user picks ONE content type before keywords are
// found or read. The list comes from the server (GET /api/pseo/bulk/content-types,
// server/pseo/contentTypes.js), Mixed last.
export default function ContentTypePicker({ types, loadError, value, onChoose, onClose }) {
  const [selected, setSelected] = useState(value || null);
  return (
    <Modal
      title="Choose a content type"
      subtitle="Keyword suggestions and every page follow it."
      onClose={onClose}
      size="xl"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => onChoose(selected)} disabled={!selected}>
            Use this type
          </Button>
        </>
      }
    >
      <div className="p-5">
        {loadError && <Alert tone="danger">{loadError}</Alert>}
        <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Content type">
          {types.map((t) => {
            const active = selected === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setSelected(t.id)}
                className={`text-left rounded-xl border p-3.5 transition-colors ${active ? 'border-accent bg-accent-soft' : 'border-gray-200 hover:border-gray-300'}`}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-gray-900">{t.label}</span>
                  {active && <Check className="w-4 h-4 text-accent shrink-0" />}
                </span>
                <span className="block text-xs text-gray-500 mt-1">{t.shortDescription}</span>
              </button>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}

export function ContentTypeChip({ type, onChange }) {
  if (!type) return null;
  return (
    <div className="flex items-center gap-2 text-sm mb-4">
      <LayoutTemplate className="w-4 h-4 text-accent" />
      <span className="text-gray-500">Content type:</span>
      <span className="rounded-full bg-accent-soft px-2.5 py-0.5 text-xs font-medium text-gray-800">{type.label}</span>
      {onChange && (
        <button type="button" onClick={onChange} className="text-xs text-accent hover:text-accent-hover">
          Change
        </button>
      )}
    </div>
  );
}
