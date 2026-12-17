/**
 * GitHub mirror suggestions for Settings → GitHub (ADR-0048).
 *
 * Presets are SUGGESTIONS ONLY — nothing is enabled until the operator clicks
 * one to add; the default config list stays empty and the origin remains the
 * final fallback. Keep the list short and mainstream: these are public
 * third-party proxies whose availability varies by region and over time, so
 * the list is a convenience, not a guarantee, and operators can still add any
 * custom HTTPS prefix or `{url}` template.
 */
export const GITHUB_MIRRORS_MAX = 8;

export const GITHUB_MIRROR_PRESETS: readonly string[] = [
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://hk.gh-proxy.com/',
  'https://edgeone.gh-proxy.com/',
  'https://cdn.gh-proxy.com/',
];

/**
 * Normalize one operator-entered mirror the same way the backend's
 * `parseGitHubMirrors` does; returns null when the entry would be rejected.
 * Only an HTTPS prefix or a template with exactly one `{url}` is accepted —
 * no credentials, query strings, fragments or the bare github.com origin.
 */
export function normalizeGithubMirrorInput(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;
  if ((value.match(/\{url\}/g) ?? []).length > 1) return null;
  if (!value.includes('{url}') && !value.endsWith('/')) value = `${value}/`;
  if (value === 'https://github.com/') return null;
  const probe = 'https://github.com/octocat/Hello-World';
  const expanded = value.includes('{url}') ? value.replace('{url}', probe) : `${value}${probe}`;
  let parsed: URL;
  try {
    parsed = new URL(expanded);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  return value;
}
