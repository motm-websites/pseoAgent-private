import { useState } from 'react';
import { useParams, useLocation, useNavigate, Link } from 'react-router-dom';
import { SlidersHorizontal, ArrowLeft } from 'lucide-react';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import Card from '../components/ui/Card.jsx';
import Button from '../components/ui/Button.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import Alert from '../components/ui/Alert.jsx';
import SiteShellCard from '../components/pseo-agent/SiteShellCard.jsx';
import ContentPreferencesForm, { useContentPreferences, CreditsPerPage } from '../components/pseo-agent/ContentPreferencesForm.jsx';

const METHOD_LABEL = { github: 'GitHub', vercel: 'Vercel', vps: 'VPS', wordpress: 'WordPress' };

// Step 2 of the workflow: Setup (connection verified) → Content Preferences
// → Keyword review → Generate. Saving here never starts generation — only
// "Finalize Keywords" on the review page does. Preferences are stored on the
// project (server: lpb_projects.content_preferences), so returning to this
// page later shows what was saved. Router state from Setup (plan/entries)
// is passed through to the review page untouched. The form itself is shared
// with "Automated pages" (ContentPreferencesForm.jsx).
export default function PseoAgentPreferences() {
  const { id: projectId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();

  const prefs = useContentPreferences(projectId);
  const { publishMethod, loading, loadError, error, setError } = prefs;
  const [saving, setSaving] = useState(false);

  async function handleContinue() {
    setSaving(true);
    try {
      if (!(await prefs.save())) {
        setSaving(false);
        return;
      }
      navigate(`/projects/${projectId}/review`, { state: location.state || undefined });
    } catch (err) {
      setError({ field: 'save', message: err.message });
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <PseoAgentLayout>
        <main className="px-4 py-10">
          <div className="max-w-2xl mx-auto space-y-4">
            <Skeleton className="h-8 w-48" />
            <Skeleton className="h-96 w-full" />
          </div>
        </main>
      </PseoAgentLayout>
    );
  }

  if (loadError) {
    return (
      <PseoAgentLayout>
        <main className="px-4 py-10">
          <div className="max-w-2xl mx-auto">
            <Card padding="lg">
              <Alert tone="danger">{loadError}</Alert>
            </Card>
          </div>
        </main>
      </PseoAgentLayout>
    );
  }

  return (
    <PseoAgentLayout>
      <main className="px-4 py-10">
        <div className="max-w-2xl mx-auto space-y-5">
          <Card padding="lg">
            <div className="flex items-center gap-2 mb-1.5">
              <span className="flex w-8 h-8 items-center justify-center rounded-lg bg-accent-soft">
                <SlidersHorizontal className="w-4 h-4 text-accent" />
              </span>
              <h1 className="text-xl font-bold text-gray-900 tracking-tight">Content Preferences</h1>
            </div>
            <p className="text-sm text-gray-500 leading-relaxed pl-10">
              Your publishing connection is verified{publishMethod ? ` (${METHOD_LABEL[publishMethod] || publishMethod})` : ''}. Choose how each page
              should look, then review your keywords. Nothing is generated until you finalize the keywords. Leave anything on
              Default to keep the standard behavior.
            </p>
          </Card>

          <Card padding="lg">
            <ContentPreferencesForm prefs={prefs} disabled={saving} />
          </Card>

          {/* Only static HTML pages (VPS upload, GitHub static files) use the stored header & footer. */}
          {(publishMethod === 'vps' || publishMethod === 's3' || publishMethod === 'github') && <SiteShellCard projectId={projectId} />}

          <Card padding="lg">
            {prefs.credits && (
              <div className="mb-4">
                <CreditsPerPage credits={prefs.credits} />
              </div>
            )}
            {error.field === 'save' && <Alert tone="danger" className="mb-3">{error.message}</Alert>}
            <Button size="lg" fullWidth loading={saving} disabled={saving} onClick={handleContinue}>
              {saving ? 'Saving…' : 'Continue to keyword review'}
            </Button>
            <p className="text-xs text-gray-400 mt-2 text-center">Nothing is generated yet — you'll review and finalize your keywords next.</p>
            <div className="mt-3 text-center">
              <Link to="/" className="inline-flex items-center gap-1 text-xs text-gray-400 hover:text-gray-600">
                <ArrowLeft className="w-3.5 h-3.5" /> Back to projects
              </Link>
            </div>
          </Card>
        </div>
      </main>
    </PseoAgentLayout>
  );
}
