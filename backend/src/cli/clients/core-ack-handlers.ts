import type { CoreClientId } from './reserved.js';
import type { ClientAckHandler } from './ack-types.js';
import { browserKittenAck } from './browserkitten-ack.js';

/**
 * The inbound acks this BUILD answers — one handler per client id, keyed flat
 * beside the adapters (`<client>-ack.ts`), the same shape as `core-adapters.ts`.
 * Typed `Partial<Record<CoreClientId, …>>` so a typo'd or retired id is a
 * compile error. Plugin clients contribute through `ClientAdapter.handleClientAck`
 * and never appear here.
 */
export const CORE_ACK_HANDLERS: Partial<Record<CoreClientId, ClientAckHandler>> = {
  browserkitten: browserKittenAck,
};
