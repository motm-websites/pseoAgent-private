import Field from '../ui/Field.jsx';
import SegmentedControl from '../ui/SegmentedControl.jsx';

// Shared "pick a hosting/deployment method, then fill in its credential
// fields" building block — used identically by PublishTargetsSection.jsx
// (the "Manage connections" surface) and PseoAgentSetup.jsx's combined
// initial setup form, which collects hosting/deployment credentials up
// front rather than as a later, separate step. Every field name here
// matches what the backend adapters actually read
// (server/pseo/publishers/vercelAdapter.js/vpsAdapter.js/
// wordpressAdapter.js) — see buildDeploymentConfigAndToken() below.

export const DEPLOYMENT_METHODS = [
  { value: 'vercel', label: 'Vercel' },
  { value: 'vps', label: 'VPS' },
  { value: 'wordpress', label: 'WordPress' },
  { value: 's3', label: 'AWS S3' },
];

export const EMPTY_DEPLOYMENT_FORMS = {
  vercel: { projectId: '', teamId: '', deployHookUrl: '', pageUrlTemplate: '', token: '' },
  vps: { sshHost: '', sshPort: '22', sshUsername: '', remotePath: '', hostKeyFingerprint: '', pageUrlTemplate: '', token: '' },
  // pageUrlTemplate/authorId are both optional — omitting either preserves
  // WordPress's own default behavior exactly (data.link as the canonical
  // URL; the authenticated account as the post author). See
  // server/pseo/publishers/wordpressAdapter.js for exactly how each is used.
  wordpress: { siteUrl: '', username: '', pageUrlTemplate: '', authorId: '', token: '' },
  // server/pseo/publishers/s3Adapter.js — token is the IAM secret access key.
  s3: { bucket: '', region: '', accessKeyId: '', prefix: '', keyStyle: 'html', pageUrlTemplate: '', cloudfrontDistributionId: '', token: '' },
};

// Turns one method's form values into the { config, token } shape
// saveAndVerifyPublishTarget()/POST /analyze-and-run actually expect —
// mirrors server/pseo/publishTargets.js's own config field names exactly, so
// there is exactly one place (here) that has to stay in sync with the
// backend adapters' expected config shape.
export function buildDeploymentConfigAndToken(method, forms) {
  if (method === 'vercel') {
    const f = forms.vercel;
    return {
      config: {
        projectId: f.projectId.trim(),
        ...(f.teamId.trim() ? { teamId: f.teamId.trim() } : {}),
        ...(f.deployHookUrl.trim() ? { deployHookUrl: f.deployHookUrl.trim() } : {}),
        ...(f.pageUrlTemplate.trim() ? { pageUrlTemplate: f.pageUrlTemplate.trim() } : {}),
      },
      token: f.token.trim(),
    };
  }
  if (method === 'vps') {
    const f = forms.vps;
    return {
      config: {
        sshHost: f.sshHost.trim(),
        sshPort: Number(f.sshPort) || 22,
        sshUsername: f.sshUsername.trim(),
        remotePath: f.remotePath.trim(),
        hostKeyFingerprint: f.hostKeyFingerprint.trim(),
        ...(f.pageUrlTemplate.trim() ? { pageUrlTemplate: f.pageUrlTemplate.trim() } : {}),
      },
      token: f.token.trim(),
    };
  }
  if (method === 's3') {
    const f = forms.s3;
    return {
      config: {
        bucket: f.bucket.trim(),
        region: f.region.trim(),
        accessKeyId: f.accessKeyId.trim(),
        ...(f.prefix.trim() ? { prefix: f.prefix.trim().replace(/^\/+|\/+$/g, '') } : {}),
        keyStyle: f.keyStyle === 'index' ? 'index' : 'html',
        pageUrlTemplate: f.pageUrlTemplate.trim(),
        ...(f.cloudfrontDistributionId.trim() ? { cloudfrontDistributionId: f.cloudfrontDistributionId.trim().toUpperCase() } : {}),
      },
      token: f.token.trim(),
    };
  }
  const f = forms.wordpress;
  return { config: { siteUrl: f.siteUrl.trim(), username: f.username.trim() }, token: f.token.trim() };
}

// A method is "fillable" (safe to submit) once its own required fields are
// non-empty — used to gate a submit button without duplicating this list a
// third time at each call site.
export function isDeploymentFormComplete(method, forms) {
  if (method === 'vercel') return Boolean(forms.vercel.projectId.trim() && forms.vercel.token.trim());
  if (method === 'vps') {
    const f = forms.vps;
    // pageUrlTemplate is now REQUIRED, not optional — the backend
    // (vpsAdapter.js's verifyViaSftp()) refuses to connect a target without
    // one, since remotePath alone (a server-side filesystem path) can never
    // be turned into the public URL needed to verify a page actually went
    // live. A target saved without it would otherwise upload successfully
    // via SFTP and then run a guaranteed-to-fail 8-minute live-check.
    return Boolean(
      f.sshHost.trim() && f.sshUsername.trim() && f.remotePath.trim() && f.hostKeyFingerprint.trim() && f.pageUrlTemplate.trim() && f.token.trim()
    );
  }
  if (method === 'wordpress') {
    const f = forms.wordpress;
    return Boolean(f.siteUrl.trim() && f.username.trim() && f.token.trim());
  }
  if (method === 's3') {
    const f = forms.s3;
    return Boolean(f.bucket.trim() && f.region.trim() && f.accessKeyId.trim() && f.pageUrlTemplate.trim() && f.token.trim());
  }
  return false;
}

export default function DeploymentMethodFields({ method, onMethodChange, forms, onFieldChange, disabled, showMethodPicker = true }) {
  const set = (m, field) => (e) => onFieldChange(m, field, e.target.value);

  return (
    <div className="space-y-3">
      {showMethodPicker && <SegmentedControl options={DEPLOYMENT_METHODS} value={method} onChange={onMethodChange} disabled={disabled} />}

      {method === 'vercel' && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Field noAutofill label="Project ID" placeholder="prj_xxx" value={forms.vercel.projectId} onChange={set('vercel', 'projectId')} disabled={disabled} />
            <Field noAutofill label="Team ID (optional)" placeholder="team_xxx" value={forms.vercel.teamId} onChange={set('vercel', 'teamId')} disabled={disabled} />
          </div>
          <Field noAutofill
            label="Deploy Hook URL (optional)"
            placeholder="https://api.vercel.com/v1/hooks/…"
            value={forms.vercel.deployHookUrl}
            onChange={set('vercel', 'deployHookUrl')}
            disabled={disabled}
            helperText="Only used as a fallback when no GitHub source is connected."
          />
          <Field noAutofill
            label="Page URL template (optional)"
            placeholder="https://mysite.com/insights/{slug}"
            value={forms.vercel.pageUrlTemplate}
            onChange={set('vercel', 'pageUrlTemplate')}
            disabled={disabled}
            helperText="Lets us confirm the specific page went live, not just the deployment."
          />
          <Field
            label="Vercel API token"
            secret
            value={forms.vercel.token}
            onChange={set('vercel', 'token')}
            disabled={disabled}
          />
        </div>
      )}

      {method === 'vps' && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Field noAutofill label="SSH host" placeholder="1.2.3.4 or myhost.com" value={forms.vps.sshHost} onChange={set('vps', 'sshHost')} disabled={disabled} />
            <Field noAutofill label="SSH port" placeholder="22" value={forms.vps.sshPort} onChange={set('vps', 'sshPort')} disabled={disabled} />
          </div>
          <Field label="SSH username" placeholder="deploy" noAutofill value={forms.vps.sshUsername} onChange={set('vps', 'sshUsername')} disabled={disabled} />
          <Field noAutofill
            label="Remote path"
            placeholder="/var/www/pseo-pages"
            value={forms.vps.remotePath}
            onChange={set('vps', 'remotePath')}
            disabled={disabled}
            helperText="The server-side FILESYSTEM directory pages are uploaded to via SFTP — not a URL. Set the public URL separately below."
          />
          <Field noAutofill
            label="Host key fingerprint"
            placeholder="SHA256:…"
            value={forms.vps.hostKeyFingerprint}
            onChange={set('vps', 'hostKeyFingerprint')}
            disabled={disabled}
            helperText="Get this with: ssh-keyscan <host> | ssh-keygen -lf -"
          />
          <Field noAutofill
            label="Page URL template"
            placeholder="https://mysite.com/{filename}"
            value={forms.vps.pageUrlTemplate}
            onChange={set('vps', 'pageUrlTemplate')}
            disabled={disabled}
            helperText='Required. This is the PUBLIC BROWSER URL the page is actually served at — never the same as "Remote path" above, which is only the server-side filesystem location the file is uploaded to. Use {filename} for the exact uploaded file (e.g. "my-page.html"), or {slug} for the bare slug with no extension.'
          />
          <Field
            label="SSH private key"
            as="textarea"
            rows={4}
            className="font-mono text-xs"
            noAutofill
            placeholder="-----BEGIN OPENSSH PRIVATE KEY-----…"
            value={forms.vps.token}
            onChange={set('vps', 'token')}
            disabled={disabled}
            helperText="Use a dedicated, passphrase-less deploy key — never your personal key."
          />
        </div>
      )}

      {method === 's3' && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Field noAutofill label="Bucket name" placeholder="www.example.com" value={forms.s3.bucket} onChange={set('s3', 'bucket')} disabled={disabled} />
            <Field noAutofill label="Region" placeholder="us-east-1" value={forms.s3.region} onChange={set('s3', 'region')} disabled={disabled} />
          </div>
          <Field noAutofill
            label="Folder in the bucket (optional)"
            placeholder="insights"
            value={forms.s3.prefix}
            onChange={set('s3', 'prefix')}
            disabled={disabled}
            helperText="New pages go in this folder. Leave empty for the bucket root. Existing files are never overwritten."
          />
          <Field
            label="File style"
            as="select"
            value={forms.s3.keyStyle}
            onChange={set('s3', 'keyStyle')}
            disabled={disabled}
            helperText='Match how the site serves pages: "my-page.html", or "my-page/index.html" for URLs ending in "/my-page/".'
          >
            <option value="html">my-page.html</option>
            <option value="index">my-page/index.html</option>
          </Field>
          <Field noAutofill
            label="Page URL template"
            placeholder="https://example.com/insights/{slug}.html"
            value={forms.s3.pageUrlTemplate}
            onChange={set('s3', 'pageUrlTemplate')}
            disabled={disabled}
            helperText="Required. The public address a page is served at, with {slug} for the page name. Used to confirm every page is really live."
          />
          <Field
            noAutofill
            label="CloudFront distribution ID (if the site uses CloudFront)"
            placeholder="E1ABCDEF2GHIJK"
            value={forms.s3.cloudfrontDistributionId}
            onChange={set('s3', 'cloudfrontDistributionId')}
            disabled={disabled}
            helperText="We clear CloudFront's cache for each page after publishing, so the new page shows straight away."
          />
          <Field label="Access key ID" placeholder="AKIA…" noAutofill value={forms.s3.accessKeyId} onChange={set('s3', 'accessKeyId')} disabled={disabled} />
          <Field
            label="Secret access key"
            secret
            value={forms.s3.token}
            onChange={set('s3', 'token')}
            disabled={disabled}
            helperText="Use an IAM user limited to this bucket: s3:ListBucket, s3:GetObject, s3:PutObject (s3:DeleteObject to remove pages). With CloudFront also: cloudfront:GetDistribution and cloudfront:CreateInvalidation."
          />
        </div>
      )}

      {method === 'wordpress' && (
        <div className="space-y-2">
          <Field noAutofill label="Site URL" placeholder="https://myshop.com" value={forms.wordpress.siteUrl} onChange={set('wordpress', 'siteUrl')} disabled={disabled} />
          <Field label="Username" noAutofill value={forms.wordpress.username} onChange={set('wordpress', 'username')} disabled={disabled} />
          <Field
            label="Application password"
            secret
            value={forms.wordpress.token}
            onChange={set('wordpress', 'token')}
            disabled={disabled}
            helperText="Create one under WordPress Admin → Users → Profile → Application Passwords."
          />
        </div>
      )}
    </div>
  );
}
