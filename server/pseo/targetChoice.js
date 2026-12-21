import path from 'node:path';
import { splitRenderable } from './siteShell.js';
import { pickSourceTarget, pickDeploymentTarget } from './publishTargets.js';
import { resolvePseoOutputFolder, DEFAULT_STATIC_OUTPUT } from './publishers/githubTargetPublisher.js';

// Which connection a page is published (or re-published) through, when a
// project has more than one (e.g. a GitHub repo AND a VPS upload).
//
//  1. the connection the page was last published with (publish_target_id,
//     saved on every publish), else inferred from its saved path/URL;
//  2. for a page with no history: the deployment connection, else the source
//     connection, as before — but only connections that have saved credentials.
//
// A page whose own connection has no credentials is NOT moved to another one
// (that would publish a second copy at a different URL): it gets
// NO_CREDENTIALS_REASON instead.

export const NO_CREDENTIALS_REASON = 'connection has no saved credentials — reconnect in Publishing settings';

export function hasCredentials(target) {
  return typeof target?.encrypted_credentials === 'string' && target.encrypted_credentials.length > 0;
}

const templateRe = (template) => {
  try {
    const escaped = template.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{(filename|slug)\\\}/g, '[^/?#]+');
    return new RegExp(`^${escaped}/?$`, 'i');
  } catch {
    return null;
  }
};

// Does this target's own publish produce this page's saved path/URL?
function producedBy(target, entry) {
  const pagePath = entry.page_path || '';
  const urls = [entry.live_url, entry.expected_url].filter(Boolean);
  if (target.method === 'vps') {
    const dir = target.config?.remotePath ? path.posix.normalize(target.config.remotePath).replace(/\/+$/, '') : null;
    if (dir && pagePath.startsWith(`${dir}/`)) return true;
    const re = target.config?.pageUrlTemplate ? templateRe(target.config.pageUrlTemplate) : null;
    return Boolean(re && urls.some((u) => re.test(u)));
  }
  if (target.method === 's3') {
    if (target.config?.bucket && pagePath.startsWith(`s3://${target.config.bucket}/`)) return true;
    const re = target.config?.pageUrlTemplate ? templateRe(target.config.pageUrlTemplate) : null;
    return Boolean(re && urls.some((u) => re.test(u)));
  }
  if (target.method === 'github') {
    let output = DEFAULT_STATIC_OUTPUT;
    try {
      output = resolvePseoOutputFolder(target.config) || DEFAULT_STATIC_OUTPUT;
    } catch {
      // invalid folder config: only the default path can be recognised
    }
    if (pagePath.startsWith(`/${output.repoDir}/`)) return true;
    // The connection's checked public URL (urlProbe.js).
    const patternRe = target.config?.urlPattern ? templateRe(target.config.urlPattern) : null;
    if (patternRe && urls.some((u) => patternRe.test(u))) return true;
    // Default static output's public URL is the repo path itself (/pseo-pages/<slug>.html).
    return !output.explicit && urls.some((u) => {
      try {
        return new URL(u).pathname.startsWith(`/${output.repoDir}/`);
      } catch {
        return false;
      }
    });
  }
  return false;
}

// The connection a page was published with, from its saved id, else its
// saved path/URL when exactly one connection matches. null when unknown.
export function publishedTargetFor(entry, targets) {
  if (!entry) return null;
  if (entry.publish_target_id) {
    const saved = targets.find((t) => t.id === entry.publish_target_id);
    if (saved) return saved;
  }
  const matches = targets.filter((t) => producedBy(t, entry));
  return matches.length === 1 ? matches[0] : null;
}

// -> { target, how: 'saved' | 'inferred' | 'default' } or { target: null, reason }
// `targets` are the project's VERIFIED connections. reason null = no connection at all.
export function choosePublishTarget({ entry, targets }) {
  const own = publishedTargetFor(entry, targets);
  if (own) {
    if (!hasCredentials(own)) return { target: null, reason: NO_CREDENTIALS_REASON, method: own.method };
    return { target: own, how: entry.publish_target_id === own.id ? 'saved' : 'inferred' };
  }
  const usable = targets.filter(hasCredentials);
  const target = pickDeploymentTarget(usable) || pickSourceTarget(usable);
  if (target) return { target, how: 'default' };
  return { target: null, reason: targets.length ? NO_CREDENTIALS_REASON : null };
}

export const SOURCE_TARGET_METHODS = ['github', 'nextjs'];
export function isSourceTarget(target) {
  return SOURCE_TARGET_METHODS.includes(target?.method);
}

// Re-render plan for a project's pages (site-shell refresh / retry): each page
// goes through its own connection. GitHub pages are batched (few commits, one
// rebuild); pages on another connection (VPS upload) go one at a time; pages
// with no saved content or no usable connection are skipped with a reason.
export function planRerender({ pages, targets }) {
  const { renderable, skipped } = splitRenderable(pages);
  const plan = { githubTarget: null, githubPages: [], otherPages: [], skipped: [...skipped] };
  for (const entry of renderable) {
    const choice = choosePublishTarget({ entry, targets });
    if (!choice.target) {
      plan.skipped.push({ entryId: entry.id, keyword: entry.keyword || null, reason: choice.reason || 'no publishing connection' });
    } else if (choice.target.method === 'github') {
      plan.githubTarget = choice.target; // at most one GitHub connection per project
      plan.githubPages.push(entry);
    } else {
      plan.otherPages.push(entry);
    }
  }
  return plan;
}
