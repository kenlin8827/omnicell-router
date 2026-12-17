/**
 * Client-coordination HTTP routes (inbound callbacks from client runtimes).
 *
 * Layered on purpose: `server.ts` mounts ONE registrar here; each concern gets
 * one flat module in this folder (`ack.ts` = the generic ack endpoint), and
 * each client's handler is a flat `<client>-ack.ts` beside its adapter under
 * `cli/clients/`:
 *
 *   server.ts
 *     └─ routes/clients/index.ts   registerClientRoutes(app)
 *          └─ ack.ts              generic POST /api/client-bootstrap/:client/ack
 *               └─ cli/clients/   adapters + `<client>-ack.ts` + ack-registry.ts
 *
 * Future client-scoped endpoints belong here as sibling modules registered
 * from this index — server.ts should not change.
 */
import type { FastifyInstance } from 'fastify';
import { registerClientAckRoutes } from './ack.js';

export { isClientAckPath } from './ack.js';

export function registerClientRoutes(app: FastifyInstance): void {
  registerClientAckRoutes(app);
}
