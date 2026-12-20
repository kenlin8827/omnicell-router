import { capabilitiesFor } from './capabilities.js';
import type { CanonicalCandidate, CanonicalRequest, CanonicalResponse, OutputItem, ProtocolId, ToolDef } from './types.js';

export interface DroppedPortableChatTool {
  type: 'builtin' | 'custom';
  name: string;
}

export interface PortableChatDegradation {
  request: CanonicalRequest;
  dropped: DroppedPortableChatTool[];
}

function droppedToolName(tool: Extract<ToolDef, { type: 'builtin' | 'custom' }>): string {
  if (tool.type === 'custom') return tool.name;
  const nested = tool.config?.name;
  return typeof nested === 'string' && nested ? `${tool.kind}:${nested}` : tool.kind;
}

/**
 * Drop tool definitions the portable Chat contract cannot express (hosted/builtin
 * tools and freeform/grammar custom tools) so a Responses client (Codex, ChatGPT
 * Desktop) keeps its ordinary function tools and conversation on a chat-only
 * upstream. The returned request is a copy; canonical capture/history is untouched.
 * A forced tool_choice for a dropped custom tool degrades to automatic choice.
 */
export function degradePortableChatTools(ir: CanonicalRequest): PortableChatDegradation {
  if (!ir.tools?.length) return { request: ir, dropped: [] };
  const kept: ToolDef[] = [];
  const dropped: DroppedPortableChatTool[] = [];
  const droppedCustom = new Set<string>();
  for (const tool of ir.tools) {
    if (tool.type === 'builtin' || tool.type === 'custom') {
      dropped.push({ type: tool.type, name: droppedToolName(tool) });
      if (tool.type === 'custom') droppedCustom.add(tool.name);
      continue;
    }
    kept.push(tool);
  }
  if (dropped.length === 0) return { request: ir, dropped };

  let toolChoice = ir.toolChoice;
  if (toolChoice?.type === 'custom' && droppedCustom.has(toolChoice.name)) {
    toolChoice = undefined;
  } else if (toolChoice?.type === 'allowed') {
    const tools = toolChoice.tools.filter(
      (entry) => !(entry.type === 'custom' && droppedCustom.has(entry.name)),
    );
    if (tools.length === 0) toolChoice = undefined;
    else if (tools.length !== toolChoice.tools.length) toolChoice = { ...toolChoice, tools };
  }
  // No callable tool survives: a forced/restricted choice would name a tool the
  // wire never received, which strict Chat upstreams reject.
  if (kept.length === 0) toolChoice = undefined;

  const request: CanonicalRequest = { ...ir };
  if (kept.length > 0) request.tools = kept;
  else delete request.tools;
  if (toolChoice === undefined) delete request.toolChoice;
  else if (toolChoice !== ir.toolChoice) request.toolChoice = toolChoice;
  return { request, dropped };
}

/** Tool definitions a served wire had to drop at the portable Chat boundary. */
export function droppedPortableChatTools(
  ir: CanonicalRequest,
  protocol: string,
): DroppedPortableChatTool[] {
  const caps = capabilitiesFor(protocol as ProtocolId);
  if (caps.toolKinds.builtin && caps.toolKinds.custom) return [];
  const dropped: DroppedPortableChatTool[] = [];
  for (const tool of ir.tools ?? []) {
    if (tool.type === 'builtin' && !caps.toolKinds.builtin) {
      dropped.push({ type: 'builtin', name: droppedToolName(tool) });
    } else if (tool.type === 'custom' && !caps.toolKinds.custom) {
      dropped.push({ type: 'custom', name: droppedToolName(tool) });
    }
  }
  return dropped;
}

/**
 * Output-direction Chat boundary (ADR-0033 amendment, northbound): a chat
 * client can neither render nor ever replay an opaque reasoning/thinking
 * signature or an `encrypted_content` blob — the request-direction strict gate
 * refuses them, so the tokens are dead weight BY CONSTRUCTION on this wire.
 * Refusing the whole turn mid-stream over them breaks an otherwise perfect
 * answer, so the boundary strips the opaque field (text/summary keep flowing
 * as `reasoning_content`; a signed tool call keeps its name and arguments) and
 * the count rides the trace + `X-OCR-Stripped-Signatures` so the loss is
 * visible, never silent. The canonical response is copied, never mutated:
 * capture, history and same-provider replay keep the signatures intact.
 */
export function stripSignedOutputItemsForChat(
  items: readonly OutputItem[],
): { items: OutputItem[]; stripped: number } {
  let stripped = 0;
  let out: OutputItem[] | undefined;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const signed =
      (item.type === 'reasoning' && (item.signature !== undefined || item.encrypted !== undefined)) ||
      (item.type === 'tool_call' && item.signature !== undefined);
    if (!signed) {
      out?.push(item);
      continue;
    }
    stripped++;
    out ??= items.slice(0, i);
    if (item.type === 'tool_call') {
      const { signature: _sig, ...rest } = item;
      out.push(rest);
      continue;
    }
    const { signature: _s, encrypted: _e, ...rest } = item;
    // Nothing renderable remains: chat never emits a reasoning item as its own
    // output part, so an opaque-only item would only re-trigger the strict gate.
    if (rest.text !== undefined || rest.summary?.length) out.push(rest);
  }
  return out ? { items: out, stripped } : { items: items as OutputItem[], stripped };
}

export interface SignedResponseStrip {
  /** Stripped copy of the response — the SAME object when nothing was stripped. */
  response: CanonicalResponse;
  stripped: number;
}

/** {@link stripSignedOutputItemsForChat} lifted onto a whole canonical response
 *  (primary output AND every candidate). Shallow copies only; untouched
 *  candidates keep their object identity. */
export function stripSignedResponseForChat(
  response: CanonicalResponse,
): SignedResponseStrip {
  const primary = stripSignedOutputItemsForChat(response.output);
  let candidates: CanonicalCandidate[] | undefined;
  let candidatesStripped = 0;
  if (response.candidates?.length) {
    candidatesStripped = response.candidates.reduce(
      (n, c) => n + stripSignedOutputItemsForChat(c.output).stripped, 0);
    if (candidatesStripped > 0) {
      candidates = response.candidates.map((c) => {
        const a = stripSignedOutputItemsForChat(c.output);
        return a.stripped > 0 ? { ...c, output: a.items } : c;
      });
    }
  }
  const stripped = primary.stripped + candidatesStripped;
  if (stripped === 0) return { response, stripped };
  return {
    response: {
      ...response,
      output: primary.items,
      ...(candidates ? { candidates } : {}),
    },
    stripped,
  };
}
