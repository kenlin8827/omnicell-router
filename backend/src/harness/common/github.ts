import { resolveGithubToken } from '../../integrations/github.js';

/**
 * GitHub request headers — one place for the token, shared by every reader that talks to the API
 * (the on-demand star resolver and the operator-marketplace manifest probes). A second copy would
 * drift the day one of them learns a new header. The token comes from the shared resolve chain
 * (console setting → GITHUB_TOKEN env → anonymous), so a token entered in Local Settings raises
 * the API ceiling for every reader without a gateway restart.
 */
export function githubHeaders(): Record<string, string> {
  const { token } = resolveGithubToken();
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'omnicellrouter-harness',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}
