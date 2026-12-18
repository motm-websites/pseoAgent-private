import { useEffect, useState } from 'react';
import { Sparkles, Info } from 'lucide-react';
import { fetchAiConfig, updateProjectAiConfig } from '../../api.js';
import Field from '../ui/Field.jsx';
import Skeleton from '../ui/Skeleton.jsx';
import SectionLabel from '../ui/SectionLabel.jsx';
import SegmentedControl from '../ui/SegmentedControl.jsx';

// The project's AI provider/model choice, shared by "Create new pages" and
// "Automated pages". Every batch starts on the cost-efficient default
// (OpenAI's first model, GPT-6.1 Terra), whatever the project used last time,
// so nobody has to remember to switch back after picking a pricier model.
// save() writes the choice to the project (PATCH /projects/:id/ai-config)
// when it differs from what the project has saved (GET /api/projects returns
// ai_provider/ai_model), so the batch about to start uses it.
export function useAiModelChoice(project) {
  const [providers, setProviders] = useState([]);
  const [provider, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [saved, setSaved] = useState({ provider: '', model: '' });
  const [previous, setPrevious] = useState(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!project) return undefined;
    let cancelled = false;
    fetchAiConfig()
      .catch(() => ({ providers: [] }))
      .then((result) => {
        if (cancelled) return;
        const list = result.providers || [];
        const p = list.find((x) => x.id === 'openai') ? 'openai' : list[0]?.id || 'openai';
        const m = list.find((x) => x.id === p)?.models?.[0]?.id || '';
        setProviders(list);
        setProviderId(p);
        setModel(m);
        // What the project has saved (null/null = the server default, which
        // is this same model), so save() only writes when it differs.
        const savedProvider = project.ai_provider || p;
        const savedModel = project.ai_model || (savedProvider === p ? m : '');
        setSaved({ provider: savedProvider, model: savedModel });
        if (savedProvider !== p || savedModel !== m) {
          const entry = list.find((x) => x.id === savedProvider);
          const label = entry?.models?.find((x) => x.id === savedModel)?.label || entry?.label || savedModel || savedProvider;
          setPrevious(label);
        }
        setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [project?.id]);

  const setProvider = (id) => {
    setProviderId(id);
    setModel(providers.find((x) => x.id === id)?.models?.[0]?.id || '');
  };
  const changed = provider !== saved.provider || model !== saved.model;

  async function save() {
    if (!changed) return;
    await updateProjectAiConfig(project.id, { aiProvider: provider, aiModel: model });
    setSaved({ provider, model });
  }

  return { providers, provider, model, setProvider, setModel, changed, ready, save, previous };
}

export default function AiModelPicker({ choice, disabled = false, description = 'Powers keyword planning, research, and content generation.' }) {
  const entry = choice.providers.find((p) => p.id === choice.provider);
  const options = choice.providers.map((p) => ({ value: p.id, label: p.label, dot: p.keyConfigured ? 'bg-emerald-400' : 'bg-gray-300' }));
  return (
    <div>
      <SectionLabel icon={Sparkles}>AI model</SectionLabel>
      <p className="text-xs text-gray-500 mb-3 -mt-2">{description}</p>
      {!choice.ready ? (
        <Skeleton className="h-9 w-full" />
      ) : (
        <>
          <SegmentedControl options={options} value={choice.provider} onChange={choice.setProvider} disabled={disabled} />
          {entry?.models?.length > 1 && (
            <div className="max-w-xs mt-3">
              <Field as="select" label="Model" value={choice.model} onChange={(e) => choice.setModel(e.target.value)} disabled={disabled}>
                {entry.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} — {m.description}
                  </option>
                ))}
              </Field>
            </div>
          )}
          <p className="flex items-start gap-1.5 text-xs text-amber-700 bg-warning-soft border border-amber-200 rounded-lg px-2.5 py-2 mt-3">
            <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>
              Every batch starts on GPT-6.1 Terra, our cost-efficient model. Pick another model only if you need higher
              quality for this batch. The project keeps the model you start with until the next batch.
              {choice.previous ? ` This project last used ${choice.previous}.` : ''}
            </span>
          </p>
        </>
      )}
    </div>
  );
}
