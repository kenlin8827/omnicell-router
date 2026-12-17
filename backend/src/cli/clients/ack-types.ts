/**
 * Shared contract for inbound client acks.
 *
 * A client whose `setup()` provisions a bridge/script INSIDE the client's own
 * runtime registers a handler for that client id (flat file `<client>-ack.ts`
 * in this folder, mapped in `core-ack-handlers.ts`, or contributed by a
 * plugin's `ClientAdapter.handleClientAck`). The handler validates its own
 * credential (e.g. a one-time nonce) and answers with the HTTP status/body the
 * generic route should send.
 */
export interface ClientAckResult {
  /** HTTP status the generic route should send (2xx also invalidates the roster cache). */
  status: number;
  /** JSON response body. */
  body: unknown;
}

/** Inbound ack payload posted by a client-side bridge. The body shape is the handler's own contract. */
export type ClientAckHandler = (
  body: Record<string, unknown>
) => Promise<ClientAckResult> | ClientAckResult;
