import { capabilitiesFor, type ProtocolCapabilities } from './capabilities.js';
import { stripContentPartSignatures } from './signature-issuer.js';
import type {
  CanonicalCandidate,
  CanonicalRequest,
  CanonicalResponse,
  InputItem,
  OutputItem,
  ProtocolId,
  ReasoningItem,
  StreamEvent,
  ToolDef,
} from './types.js';

export interface DroppedPortableChatTool {
  type: 'builtin' | 'custom';
  name: string;
}

/** Output-shaping controls a target wire has no field for. */
export type PortableDroppedControl =
  | 'include'
  | 'text.verbosity'
  | 'reasoning.summary'
  | 'reasoning.include'
  | 'gemini.include_thoughts';

export interface PortableChatDegradation {
  request: CanonicalRequest;
  dropped: DroppedPortableChatTool[];
}

export interface PortableChatProjection {
  request: CanonicalRequest;
  dropped: DroppedPortableChatTool[];
  /** Reasoning history items whose `summary[]` was folded into `text`. */
  foldedReasoningSummaries: number;
  droppedControls: PortableDroppedControl[];
}

/** Deterministic separator between a reasoning item's own text and its summary parts. */
const REASONING_PART_JOIN = '\n';

/**
 * Fold a reasoning item's `summary[]` into its `text` — the ONE prompt-bearing
 * slot a wire without structured summaries renders (`reasoning_content` /
 * `thinking`). Returns `null` when the item carries no summary, so callers keep
 * the original object identity for untouched items.
 */
function foldReasoningSummaryItem(item: ReasoningItem): ReasoningItem | null {
  if (!item.summary?.length) return null;
  const merged: ReasoningItem = { ...item };
  delete merged.summary;
  const text = [item.text, ...item.summary]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(REASONING_PART_JOIN);
  if (text) merged.text = text;
  else delete merged.text;
  return merged;
}

function droppedToolName(tool: Extract<ToolDef, { type: 'builtin' | 'custom' }>): string {
  if (tool.type === 'custom') return tool.name;
  const nested = tool.config?.name;
  return typeof nested === 'string' && nested ? `${tool.kind}:${nested}` : tool.kind;
}

/**
 * Portable boundary, request direction (ADR-0033 amendment): project a
 * canonical request onto what the target wire (`protocol`, default the portable
 * Chat contract) can express.
 *
 * A Responses client replays the reasoning items its upstream produced on the
 * previous turn, so history carries `summary[]` (shape: `{type:'reasoning',
 * summary:[…]}`) and the output-shaping controls that asked for it
 * (`reasoning.summary`, `reasoning.include`, `text.verbosity`, `include`). On a
 * wire without structured summaries the summary is PROMPT-BEARING: it is
 * folded into the item text (rendered as `reasoning_content` / `thinking`)
 * instead of dropped, and the Responses-only output-shaping controls it cannot
 * carry are removed. Hosted/builtin and custom tool definitions the target
 * cannot express are dropped by the same boundary
 * ({@link degradePortableChatTools}).
 *
 * Gemini's `thinkingConfig.includeThoughts` is an OUTPUT-SHAPING preference
 * (whether the response includes thought summaries), never prompt content: the
 * `google-gemini` wire replays it natively, every other wire drops it here
 * (`gemini.include_thoughts`). The Gemini surface still renders upstream
 * reasoning as thought parts.
 *
 * Only OUTPUT-SHAPING preferences are projected here. Signed/encrypted
 * reasoning, cache controls (which the gate places natively, drops when free or
 * refuses per ADR-0053), unrecognized controls and stateful/metadata fields
 * still reach the strict gate unchanged. The input is never mutated — canonical
 * capture and the session chain keep the request as sent.
 */
export function degradePortableChatRequest(
  ir: CanonicalRequest,
  protocol: string = 'openai-chat',
): PortableChatProjection {
  const caps = capabilitiesFor(protocol as ProtocolId);
  const keepsResponsesControls = protocol === 'openai-responses';
  const foldSummaries = !caps.reasoningSummary;
  let foldedReasoningSummaries = 0;
  let input: InputItem[] | undefined;
  if (foldSummaries) {
    for (let i = 0; i < ir.input.length; i++) {
      const item = ir.input[i]!;
      const folded = item.type === 'reasoning' ? foldReasoningSummaryItem(item) : null;
      if (folded) {
        foldedReasoningSummaries++;
        input ??= ir.input.slice(0, i);
        input.push(folded);
        continue;
      }
      input?.push(item);
    }
  }

  const droppedControls: PortableDroppedControl[] = [];
  const out: CanonicalRequest = input ? { ...ir, input } : { ...ir };
  if (!keepsResponsesControls && out.include !== undefined) {
    droppedControls.push('include');
    delete out.include;
  }
  if (out.text) {
    const text = { ...out.text };
    if (!caps.textVerbosity && text.verbosity !== undefined) {
      droppedControls.push('text.verbosity');
      delete text.verbosity;
    }
    if (Object.keys(text).length > 0) out.text = text;
    else delete out.text;
  }
  if (out.reasoning) {
    const reasoning = { ...out.reasoning };
    if (!caps.reasoningSummary && reasoning.summary !== undefined) {
      droppedControls.push('reasoning.summary');
      delete reasoning.summary;
    }
    if (!keepsResponsesControls && reasoning.include !== undefined) {
      droppedControls.push('reasoning.include');
      delete reasoning.include;
    }
    if (Object.keys(reasoning).length > 0) out.reasoning = reasoning;
    else delete out.reasoning;
  }
  if (protocol !== 'google-gemini') {
    const google = out.vendor?.['google-gemini'];
    if (google && google.includeThoughts !== undefined) {
      droppedControls.push('gemini.include_thoughts');
      const nextGoogle = { ...google };
      delete nextGoogle.includeThoughts;
      const vendor = { ...out.vendor };
      if (Object.keys(nextGoogle).length > 0) vendor['google-gemini'] = nextGoogle;
      else delete vendor['google-gemini'];
      if (Object.keys(vendor).length > 0) out.vendor = vendor;
      else delete out.vendor;
    }
  }

  const tools = degradePortableChatTools(out, caps);
  if (foldedReasoningSummaries === 0 && droppedControls.length === 0 && tools.dropped.length === 0) {
    return { request: ir, dropped: [], foldedReasoningSummaries: 0, droppedControls: [] };
  }
  return {
    request: tools.dropped.length > 0 ? tools.request : out,
    dropped: tools.dropped,
    foldedReasoningSummaries,
    droppedControls,
  };
}

/** Reasoning history items whose `summary[]` a served wire folds into text. */
export function foldedReasoningSummaries(ir: CanonicalRequest, protocol: string): number {
  const caps = capabilitiesFor(protocol as ProtocolId);
  if (caps.reasoningSummary) return 0;
  let count = 0;
  for (const item of ir.input) {
    if (item.type === 'reasoning' && item.summary?.length) count++;
  }
  return count;
}

/**
 * Portable boundary, response direction (ADR-0033 amendment): fold reasoning
 * items' `summary[]` into `text` on a COPY of the canonical response so a
 * non-Responses surface can render it (chat `reasoning_content`, anthropic
 * `thinking`). Same fold as the request direction — ONE prompt-bearing slot.
 * Canonical capture/history keep the summary untouched.
 */
export function foldReasoningSummaryResponse(
  response: CanonicalResponse,
): { response: CanonicalResponse; folded: number } {
  const primary = foldReasoningOutputItems(response.output);
  let candidates: CanonicalCandidate[] | undefined;
  let candidatesFolded = 0;
  const rawCandidates = response.candidates;
  if (rawCandidates?.length) {
    for (let i = 0; i < rawCandidates.length; i++) {
      const c = rawCandidates[i]!;
      const fold = foldReasoningOutputItems(c.output);
      if (fold.folded === 0) {
        candidates?.push(c);
        continue;
      }
      candidatesFolded += fold.folded;
      candidates ??= rawCandidates.slice(0, i);
      candidates.push({ ...c, output: fold.items });
    }
  }
  const folded = primary.folded + candidatesFolded;
  if (folded === 0) return { response, folded };
  return {
    response: {
      ...response,
      output: primary.items,
      ...(candidates ? { candidates } : {}),
    },
    folded,
  };
}

function foldReasoningOutputItems(items: readonly OutputItem[]): { items: OutputItem[]; folded: number } {
  let folded = 0;
  let out: OutputItem[] | undefined;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const merged = item.type === 'reasoning' ? foldReasoningSummaryItem(item) : null;
    if (!merged) {
      out?.push(item);
      continue;
    }
    folded++;
    out ??= items.slice(0, i);
    out.push(merged);
  }
  return out ? { items: out, folded } : { items: items as OutputItem[], folded: 0 };
}

export interface ReasoningSummaryFoldState {
  /** Output indices that have already emitted non-empty reasoning text or summary deltas. */
  readonly emittedReasoningItems: Set<string>;
}

export function createReasoningSummaryFoldState(): ReasoningSummaryFoldState {
  return { emittedReasoningItems: new Set() };
}

/**
 * Event-level half of {@link foldReasoningSummaryResponse}: summary part
 * lifecycle events are withheld, a summary text delta becomes an ordinary
 * reasoning delta (the slot chat/anthropic render), and an output item that
 * carries a summary is re-emitted folded. Returns `null` when the event must
 * not reach the encoder. The canonical event objects are never mutated.
 */
export function foldReasoningSummaryEvent(
  event: StreamEvent,
  state?: ReasoningSummaryFoldState,
): StreamEvent | null {
  const itemKey = 'index' in event ? `${event.candidateIndex ?? 0}:${event.index}` : '';
  switch (event.type) {
    case 'response.reasoning.delta':
      if (event.text) state?.emittedReasoningItems.add(itemKey);
      return event;
    case 'response.reasoning_summary.delta':
      if (event.text) state?.emittedReasoningItems.add(itemKey);
      return {
        type: 'response.reasoning.delta',
        index: event.index,
        text: event.text,
        ...(event.candidateIndex !== undefined ? { candidateIndex: event.candidateIndex } : {}),
      };
    case 'response.reasoning_summary_part.added': {
      // Mirror buffered `[item.text, ...item.summary].join('\n')`: emit a newline
      // separator before a summary part whenever a second summary starts OR the
      // same reasoning item has already streamed reasoning text before summary[0].
      const needsSeparator = event.summaryIndex > 0 || (state?.emittedReasoningItems.has(itemKey) ?? false);
      return needsSeparator
        ? {
            type: 'response.reasoning.delta',
            index: event.index,
            text: REASONING_PART_JOIN,
            ...(event.candidateIndex !== undefined ? { candidateIndex: event.candidateIndex } : {}),
          }
        : null;
    }
    case 'response.reasoning_summary.done':
      return null;
    case 'response.output_item.added':
    case 'response.output_item.done': {
      const item = event.item;
      if (item.type !== 'reasoning') return event;
      const merged = foldReasoningSummaryItem(item);
      return merged ? { ...event, item: merged } : event;
    }
    default:
      return event;
  }
}

/**
 * Drop tool definitions the target wire cannot express (hosted/builtin tools
 * and freeform/grammar custom tools) so a Responses client (Codex, ChatGPT
 * Desktop) keeps its ordinary function tools and conversation on a chat-only
 * upstream. The returned request is a copy; canonical capture/history is untouched.
 * A forced tool_choice for a dropped custom tool degrades to automatic choice.
 * `caps` defaults to the portable Chat contract so direct callers keep the
 * Chat-only behavior; the portable projection passes the target wire's caps.
 */
export function degradePortableChatTools(
  ir: CanonicalRequest,
  caps: Pick<ProtocolCapabilities, 'toolKinds'> = capabilitiesFor('openai-chat'),
): PortableChatDegradation {
  if (!ir.tools?.length) return { request: ir, dropped: [] };
  const kept: ToolDef[] = [];
  const dropped: DroppedPortableChatTool[] = [];
  const droppedCustom = new Set<string>();
  for (const tool of ir.tools) {
    if (tool.type === 'builtin' && !caps.toolKinds.builtin) {
      dropped.push({ type: tool.type, name: droppedToolName(tool) });
      continue;
    }
    if (tool.type === 'custom' && !caps.toolKinds.custom) {
      dropped.push({ type: tool.type, name: droppedToolName(tool) });
      droppedCustom.add(tool.name);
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
    if (item.type === 'message') {
      const parts = stripContentPartSignatures(item.content);
      if (parts.stripped > 0) {
        stripped += parts.stripped;
        out ??= items.slice(0, i);
        out.push({ ...item, content: parts.content });
        continue;
      }
    }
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
      const { signature: _sig, issuer: _i, ...rest } = item;
      out.push(rest);
      continue;
    }
    const { signature: _s, encrypted: _e, issuer: _i, ...rest } = item;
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

/**
 * Event-level half of {@link stripSignedResponseForChat}: strips opaque
 * signatures on both `output_item.*` and `content_part.*` events so streamed
 * Gemini content signatures and signed reasoning/tool items match the buffered
 * chat boundary. The canonical event objects are never mutated.
 */
export function stripSignedEventForChat(event: StreamEvent): StreamEvent | null {
  if (event.type === 'response.content_part.added' || event.type === 'response.content_part.done') {
    const parts = stripContentPartSignatures([event.part]);
    return parts.stripped > 0 ? { ...event, part: parts.content[0]! } : event;
  }
  if (event.type !== 'response.output_item.added' && event.type !== 'response.output_item.done') {
    return event;
  }
  const { items, stripped } = stripSignedOutputItemsForChat([event.item]);
  if (stripped === 0) return event;
  return items.length === 0 ? null : { ...event, item: items[0]! };
}
