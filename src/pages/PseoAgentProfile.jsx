import { useEffect, useState } from 'react';
import { UserRound, Check, Mail } from 'lucide-react';
import { supabase } from '../supabaseClient.js';
import { useAuth } from '../hooks/useAuth.js';
import PseoAgentLayout from '../components/pseo-agent/PseoAgentLayout.jsx';
import PageHeader from '../components/ui/PageHeader.jsx';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// SCRUM-166: Profile / account settings. The user's name and email live in
// Supabase Auth (user_metadata.full_name, which Login.jsx's sign-up form
// sets, and user.email). The email change reuses the Landing Page Builder's
// verified flow (LPB commit 1276155, SCRUM-139): Supabase's own
// updateUser({ email }) sends a confirmation link and does not change the
// email until it is clicked. The account is shared with the Landing Page
// Builder (same Supabase project), so a change applies to both.
export default function PseoAgentProfile() {
  const { user } = useAuth();
  const [fullName, setFullName] = useState(user?.user_metadata?.full_name || user?.user_metadata?.name || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  // The session can arrive after the first render: fill the name once it does.
  useEffect(() => {
    if (user && !fullName) setFullName(user.user_metadata?.full_name || user.user_metadata?.name || '');
  }, [user?.id]);

  // An email/password account can change its email here; an account that
  // signs in through another provider (e.g. Google) has it managed there.
  const isEmailProvider = (user?.app_metadata?.provider || 'email') === 'email';

  const [changingEmail, setChangingEmail] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [emailError, setEmailError] = useState('');
  const [emailSaving, setEmailSaving] = useState(false);
  const [emailSentTo, setEmailSentTo] = useState('');

  async function handleSaveName(e) {
    e.preventDefault();
    const trimmed = fullName.trim();
    setError('');
    setSaved(false);
    if (!trimmed) {
      setError('Enter your name.');
      return;
    }
    setSaving(true);
    const { error: updateError } = await supabase.auth.updateUser({ data: { full_name: trimmed } });
    setSaving(false);
    if (updateError) {
      setError(updateError.message);
      return;
    }
    setFullName(trimmed);
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  }

  async function handleChangeEmail(e) {
    e.preventDefault();
    setEmailError('');
    const trimmed = newEmail.trim();
    if (!EMAIL_RE.test(trimmed)) {
      setEmailError('Enter a valid email address.');
      return;
    }
    if (trimmed.toLowerCase() === (user?.email || '').toLowerCase()) {
      setEmailError("That's already your current email.");
      return;
    }
    setEmailSaving(true);
    const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '');
    const { error: updateError } = await supabase.auth.updateUser({ email: trimmed }, { emailRedirectTo: `${window.location.origin}${base}/profile` });
    setEmailSaving(false);
    if (updateError) {
      // Supabase's messages are specific enough to show as they are (an
      // address already in use, or too many attempts in a short time).
      setEmailError(updateError.message);
      return;
    }
    setEmailSentTo(trimmed);
    setChangingEmail(false);
    setNewEmail('');
  }

  return (
    <PseoAgentLayout>
      <main className="px-4 py-10">
        <div className="max-w-2xl mx-auto space-y-4">
          <PageHeader backTo="/" backLabel="Back to projects" icon={UserRound} title="Profile" subtitle="Your name and the email you sign in with." />

          <Card padding="lg">
            <h2 className="font-semibold text-gray-900 mb-4">Name</h2>
            <form onSubmit={handleSaveName} className="space-y-4">
              <Field label="Your name" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Jane Doe" autoComplete="name" />
              {error && <p className="text-sm text-danger">{error}</p>}
              <div className="flex items-center gap-3">
                <Button type="submit" loading={saving}>
                  Save name
                </Button>
                {saved && (
                  <span className="flex items-center gap-1 text-sm text-success">
                    <Check className="w-4 h-4" /> Saved
                  </span>
                )}
              </div>
            </form>
          </Card>

          {/* A separate form from the name above: its own save action, so
              pressing Enter in one field never submits the other. */}
          <Card padding="lg">
            <h2 className="font-semibold text-gray-900 mb-1">Email</h2>
            {!isEmailProvider ? (
              <p className="text-sm text-gray-500">
                Your email ({user?.email}) is managed by your sign-in provider and can't be changed here.
              </p>
            ) : (
              <>
                <p className="text-sm text-gray-500 mb-4">{user?.email}</p>
                {emailSentTo && !changingEmail && (
                  <p className="flex items-start gap-1.5 text-sm text-success mb-4">
                    <Mail className="w-4 h-4 mt-0.5 shrink-0" />
                    Check your inbox at {emailSentTo} to confirm this change. Your email stays as shown above until you do.
                  </p>
                )}
                {!changingEmail ? (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setChangingEmail(true);
                      setEmailError('');
                      setEmailSentTo('');
                    }}
                  >
                    Change email
                  </Button>
                ) : (
                  <form onSubmit={handleChangeEmail} className="space-y-4">
                    <Field
                      label="New email"
                      type="email"
                      value={newEmail}
                      onChange={(e) => setNewEmail(e.target.value)}
                      placeholder="you@company.com"
                      helperText="We'll send a confirmation link to this address before it takes effect. The same login is used for the Landing Page Builder."
                      autoFocus
                    />
                    {emailError && <p className="text-sm text-danger">{emailError}</p>}
                    <div className="flex items-center gap-3">
                      <Button type="submit" loading={emailSaving}>
                        Send confirmation
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => {
                          setChangingEmail(false);
                          setNewEmail('');
                          setEmailError('');
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}
              </>
            )}
          </Card>
        </div>
      </main>
    </PseoAgentLayout>
  );
}
