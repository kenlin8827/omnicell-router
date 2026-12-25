import { capabilitiesFor } from './capabilities.js';
import type {
  CanonicalResponse,
  ContentPart,
  OutputItem,
  ProtocolId,
  SignatureIssuer,
  StreamEvent,
} from './types.js';

/**
 * Opaque-signature issuers (ADR-0033 amendment).
 *
 * A signature / encrypted blob is only replayable to the protocol family that
 * minted it. The canonical IR keeps one `signature` slot and one `encrypted`
 * slot, so without an issuer tag a translator cannot tell an Anthropic
 * thinking signature from a Gemini `thoughtSignature` — and a Gemini carrier
 * happily echoes Anthropic bytes in a `thoughtSignature` field, which is how a
 * foreign blob reaches a backend that will never verify it.
 *
 * The issuer is stamped at ingress (where the wire still knows which vendor
 * minted the bytes) and checked at the gate and in every encoder.
 */
const PROTOCOL_ISSUER: Readonly<Record<string, SignatureIssuer>> = {
  'anthropic-messages': 'anthropic',
  'openai-responses': 'openai',
  'google-gemini': 'google',
};

const FILE_ISSUER: Readonly<Record<string, SignatureIssuer>> = {
  'openai-chat': 'openai',
  'openai-responses': 'openai',
  'anthropic-messages': 'anthropic',
  'google-gemini': 'google',
};

/** The issuer a carrier mints its own opaque fields for; undefined = it mints none. */
function signatureIssuerOf(protocol: ProtocolId): SignatureIssuer | undefined {
  return PROTOCOL_ISSUER[protocol];
}

/**
 * The Files API issuer namespace for a protocol. OpenAI Chat and Responses share
 * the `'openai'` Files API; Anthropic and Google own separate namespaces.
 */
export function fileIssuerOf(protocol: ProtocolId): SignatureIssuer | undefined {
  return FILE_ISSUER[protocol];
}

/** The opaque-signature surface shared by `ReasoningItem` and `ToolCallItem`. */
export interface OpaqueSignatureCarrier {
  issuer?: SignatureIssuer;
  signature?: string;
  encrypted?: string;
}

/**
 * True when the item carries opaque bytes whose STATED issuer is not this
 * carrier. An absent issuer never counts as foreign: unknown provenance keeps
 * the pre-issuer per-field rules instead of guessing.
 */
export function hasForeignSignature(item: OpaqueSignatureCarrier, protocol: ProtocolId): boolean {
  if (item.issuer === undefined) return false;
  if (item.signature === undefined && item.encrypted === undefined) return false;
  return item.issuer !== signatureIssuerOf(protocol);
}

/** One message for the gate and the encoders, so a refusal reads the same everywhere. */
export function foreignSignatureMessage(item: OpaqueSignatureCarrier, protocol: ProtocolId): string {
  return `${item.issuer} signature is not replayable to ${protocol}`;
}

export interface OutputSignatureStripOptions {
  /**
   * Drop a reasoning item that carried nothing but opaque bytes once they are
   * stripped. Chat/Anthropic already do this for unreachable items; Responses
   * keeps the empty item so streamed and buffered output indices stay identical.
   */
  dropOpaqueReasoning?: boolean;
}

export interface OutputSignatureStrip {
  items: OutputItem[];
  stripped: number;
}

/**
 * Output-direction half of the issuer rule: a carrier cannot hand a client
 * opaque bytes minted by ANOTHER carrier — the client would replay them to a
 * backend that never verifies those bytes (or the session would refuse them
 * on the next turn). Own-issuer and unknown-provenance signatures stay; a
 * tool-call signature is stripped on every wire that has no slot for it.
 */
export interface ContentSignatureStrip {
  content: ContentPart[];
  stripped: number;
}

/** Remove opaque signatures from message content parts (a Gemini-only slot). */
export function stripContentPartSignatures(content: readonly ContentPart[]): ContentSignatureStrip {
  let stripped = 0;
  let changed = false;
  const out = content.map((part) => {
    let next: ContentPart = part;
    let partChanged = false;
    if (part.type === 'file' && part.source.kind === 'content') {
      const nested = stripContentPartSignatures(part.source.parts);
      if (nested.stripped > 0) {
        stripped += nested.stripped;
        partChanged = true;
        next = { ...next, source: { kind: 'content', parts: nested.content } } as ContentPart;
      }
    }
    if ('signature' in next && next.signature !== undefined) {
      partChanged = true;
      stripped++;
      const { signature: _signature, ...rest } = next;
      next = rest as ContentPart;
    }
    if (partChanged) changed = true;
    return next;
  });
  return { content: changed ? out : (content as ContentPart[]), stripped };
}

function stripForeignOutputSignatures(
  items: readonly OutputItem[],
  protocol: ProtocolId,
  options: OutputSignatureStripOptions = {},
): OutputSignatureStrip {
  const toolCallSignatureSupported = capabilitiesFor(protocol).toolCallSignature;
  let stripped = 0;
  let out: OutputItem[] | undefined;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.type === 'reasoning') {
      // Gemini cannot carry encrypted OpenAI/Anthropic thought blobs even when
      // issuer provenance is absent; strip them on the output boundary alongside
      // foreign-issued signatures.
      const foreignEncryptedOnGemini = protocol === 'google-gemini' && item.encrypted !== undefined;
      if (!hasForeignSignature(item, protocol) && !foreignEncryptedOnGemini) {
        out?.push(item);
        continue;
      }
      stripped++;
      out ??= items.slice(0, i);
      const { signature: _sig, encrypted: _enc, issuer: _issuer, ...rest } = item;
      const renderable = rest.text !== undefined || (rest.summary?.length ?? 0) > 0;
      if (renderable || !options.dropOpaqueReasoning) out.push(rest as OutputItem);
      continue;
    }
    if (item.type === 'tool_call' && item.signature !== undefined
      && (hasForeignSignature(item, protocol) || !toolCallSignatureSupported)) {
      stripped++;
      out ??= items.slice(0, i);
      const { signature: _sig, issuer: _issuer, ...rest } = item;
      out.push(rest as OutputItem);
      continue;
    }
    if (item.type === 'message' && protocol !== 'google-gemini') {
      const parts = stripContentPartSignatures(item.content);
      if (parts.stripped > 0) {
        stripped += parts.stripped;
        out ??= items.slice(0, i);
        out.push({ ...item, content: parts.content });
        continue;
      }
    }
    out?.push(item);
  }
  return out ? { items: out, stripped } : { items: items as OutputItem[], stripped: 0 };
}

export function stripForeignSignatureResponse(
  response: CanonicalResponse,
  protocol: ProtocolId,
  options: OutputSignatureStripOptions = {},
): { response: CanonicalResponse; stripped: number } {
  const primary = stripForeignOutputSignatures(response.output, protocol, options);
  let candidates: CanonicalResponse['candidates'];
  let candidatesStripped = 0;
  if (response.candidates?.length) {
    candidates = [];
    for (const candidate of response.candidates) {
      const strip = stripForeignOutputSignatures(candidate.output, protocol, options);
      if (strip.stripped === 0) {
        candidates.push(candidate);
        continue;
      }
      candidatesStripped += strip.stripped;
      candidates.push({ ...candidate, output: strip.items });
    }
  }
  const stripped = primary.stripped + candidatesStripped;
  if (stripped === 0) return { response, stripped: 0 };
  return {
    response: {
      ...response,
      output: primary.items,
      ...(candidates ? { candidates } : {}),
    },
    stripped,
  };
}

export function stripForeignSignatureEvent(
  event: StreamEvent,
  protocol: ProtocolId,
  options: OutputSignatureStripOptions = {},
): StreamEvent | null {
  if (event.type === 'response.content_part.added' || event.type === 'response.content_part.done') {
    if (protocol === 'google-gemini') return event;
    const parts = stripContentPartSignatures([event.part]);
    return parts.stripped > 0 ? { ...event, part: parts.content[0]! } : event;
  }
  if (event.type !== 'response.output_item.added' && event.type !== 'response.output_item.done') {
    return event;
  }
  const strip = stripForeignOutputSignatures([event.item], protocol, options);
  if (strip.stripped === 0) return event;
  return strip.items.length === 0 ? null : { ...event, item: strip.items[0]! };
}
