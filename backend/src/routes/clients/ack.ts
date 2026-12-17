/**
 * Generic inbound client-ack endpoint.
 *
 * Some hooks provision a bridge/script INSIDE the client's own runtime (e.g.
 * an unpacked browser extension's service worker). The bridge applies the
 * written command on the next reload and then reports back to:
 *
 *   POST /api/client-bootstrap/:client/ack
 *     Body: handler-defined JSON object
 *
 * (The URL keeps its historical `client-bootstrap` spelling: it is already
 * baked into the `ackUrl` of bridge configs written into client folders, so
 * renaming it would strand pending commands. Code lives flat under
 * `cli/clients/` — `<client>-ack.ts` + `ack-registry.ts`.)
 *
 * This route owns ONLY the generic mechanics:
 *   - resolve `:client` in the ack handler registry, never a per-client route;
 *   - refuse clients with no registered handler (404);
 *   - reject non-object bodies (400);
 *   - turn handler exceptions into 500 and handler answers into their status;
 *   - invalidate the roster cache on any 2xx (state changed).
 * The handler owns its credential check (e.g. a one-time nonce) and the state
 * transition; the body shape is entirely the handler's contract.
 *
 * Calls arrive from the client runtime (e.g. `chrome-extension://` Origin), so
 * the path lives OUTSIDE `/api/admin/*` and is whitelisted from the inference
 * API-key gate in server.ts — the handler's nonce is the credential, never an
 * inference key.
 */
import type { FastifyInstance } from 'fastify';
import { getClientAckHandler } from '../../cli/clients/ack-registry.js';
import { invalidateRosterCache } from '../../cli/clients/index.js';

export const CLIENT_ACK_ROUTE = '/api/client-bootstrap/:client/ack';
const CLIENT_ACK_PATH_RE = /^\/api\/client-bootstrap\/[^/]+\/ack$/;

/** Whether a canonical request path is the generic client ack endpoint. */
export function isClientAckPath(path: string | null): boolean {
  return path !== null && CLIENT_ACK_PATH_RE.test(path);
}

function errorBody(message: string, code: string): { error: { message: string; code: string } } {
  return { error: { message, code } };
}

export function registerClientAckRoutes(app: FastifyInstance): void {
  app.post(CLIENT_ACK_ROUTE, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const params = (req.params ?? {}) as { client?: unknown };
    const client = typeof params.client === 'string' ? params.client.trim().toLowerCase() : '';
    const handler = client ? getClientAckHandler(client) : null;
    if (!handler) {
      return reply
        .status(404)
        .send(
          errorBody(
            `Client '${client || '?'}' has no inbound ack handler.`,
            'client_ack_handler_not_found'
          )
        );
    }
    const raw = req.body;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return reply
        .status(400)
        .send(errorBody('Request body must be a JSON object.', 'client_ack_body_invalid'));
    }
    try {
      const result = await handler(raw as Record<string, unknown>);
      if (result.status >= 200 && result.status < 300) invalidateRosterCache();
      return reply.status(result.status).send(result.body);
    } catch (err) {
      req.log?.error({ err, client }, 'client ack handler failed');
      return reply
        .status(500)
        .send(errorBody('Client ack handler failed.', 'client_ack_handler_failed'));
    }
  });
}
