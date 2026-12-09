/**
 * Console routes for NEUTRAL integration credentials (ADR-0037 §GitHub token).
 *
 * GitHub is an integration, not a local-model setting: its token is read by
 * the harness, plugin market, engine releases and Clash probe alike. These
 * endpoints own that one credential under `/api/admin/*` (webAuth-gated),
 * separate from both the whole-config editor and the local-models settings.
 *
 * The GET is display-safe — presence + source + masked hint only, never the
 * clear token. PUT with an empty token clears it (falling back to env/none).
 */
import type { FastifyInstance } from 'fastify';
import { githubTokenView, readGithubTokenSetting, writeGithubTokenSetting } from '../integrations/github.js';

export function registerIntegrationRoutes(app: FastifyInstance): void {
  app.get('/api/admin/integrations/github-token', async () => ({
    status: 'ok' as const,
    ...githubTokenView(),
  }));

  app.put('/api/admin/integrations/github-token', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.token !== 'string') {
      return reply.status(400).send({ status: 'error', message: 'token must be a string' });
    }
    try {
      writeGithubTokenSetting(body.token.trim() || undefined);
      return { status: 'ok' as const, ...githubTokenView() };
    } catch (err) {
      return reply.status(500).send({ status: 'error', message: err instanceof Error ? err.message : 'could not save token' });
    }
  });
}

/** Kept for route-level tests that need a direct read without HTTP. */
export { readGithubTokenSetting };
