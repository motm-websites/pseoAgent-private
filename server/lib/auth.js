import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import { supabase } from './supabase.js';

// Verifies the bearer token against Supabase Auth (supabase.auth.getUser())
// rather than verifying the JWT locally — no new dependency, no secret to
// manage, and this app's request volume doesn't justify the extra
// complexity. Attaches req.user = { id, email } on success.
//
// A transient failure to even REACH Supabase's Auth API (network hiccup,
// Supabase-side Auth-service slowness) is NOT the same thing as the token
// itself being invalid/expired — confirmed as a real incident where a
// perfectly valid token got reported as "invalid or expired" purely because
// the verification request itself timed out (server/lib/supabase.js's
// fetchWithTimeout now bounds how long that can take, but getUser() can
// still legitimately fail this way, just fast). isAuthRetryableFetchError()
// (re-exported by @supabase/supabase-js from @supabase/auth-js) is exactly
// the type guard @supabase/auth-js itself uses internally to distinguish
// this case — reusing it here rather than guessing at error shapes.
export async function requireAuth(req, res, next) {
  const match = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!match) {
    return res.status(401).json({ error: 'missing bearer token' });
  }
  // SCRUM-149 (same fix as LPB 877620f / SCRUM-141): requireAuth runs outside
  // the async error wrapper, so a THROWN getUser() (malformed token the
  // client library chokes on) used to escape as an unhandled rejection and
  // leave the request hanging instead of answering 401.
  let data, error;
  try {
    ({ data, error } = await supabase.auth.getUser(match[1]));
  } catch (err) {
    if (isAuthRetryableFetchError(err)) {
      return res.status(503).json({ error: 'authentication service temporarily unavailable, please retry' });
    }
    return res.status(401).json({ error: 'invalid or expired token' });
  }
  if (error) {
    if (isAuthRetryableFetchError(error)) {
      return res.status(503).json({ error: 'authentication service temporarily unavailable, please retry' });
    }
    return res.status(401).json({ error: 'invalid or expired token' });
  }
  if (!data?.user) {
    return res.status(401).json({ error: 'invalid or expired token' });
  }
  req.user = { id: data.user.id, email: data.user.email };
  next();
}
