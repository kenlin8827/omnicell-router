/**
 * Single-authority model-capability matcher and graceful media degradation.
 *
 * Separates two orthogonal gates:
 *   1. Model Capability Gate (this module, wire-agnostic): checks whether a
 *      `ModelRegistration` supports the request's modalities (`image`, `audio`,
 *      `video`, `pdf` input; `image`, `audio` output), `tool_call`, and
 *      `structured_output` — uniformly for core wires AND plugin wires.
 *   2. Wire x Model Gate (`ir/capabilities.ts` + `providers/dial-wire.ts`):
 *      checks protocol-specific carrier constraints (source kind, cache
 *      breakpoints, signatures, tool-result slots).
 *
 * Tri-state contract (ADR-0035):
 *   - `supported`   — model explicitly declares the capability
 *   - `unknown`     — model does not declare it (fallback only when no
 *                     `supported` candidate exists; never falsely evicted)
 *   - `unsupported` — model explicitly lacks it (hard-excluded and recorded
 *                     in `structuralSkips`, never counted as a failure)
 *
 * ADR-0054 section 4 preservation:
 *   Non-text parts inside `tool_result` are NOT hard requirements, because
 *   text-only tool slots degrade them in band to `[<kind> omitted]`. They are
 *   surfaced on `toolResultModalities` as a soft ordering preference only.
 */
import type { CapabilityMediaFallbackPolicy, ModelRegistration } from '../config/types.js';
import { resolveEffectiveCapabilities } from '../ir/capabilities.js';
import type { CanonicalRequest, ContentPart, InputItem, ProtocolId, TextPart } from '../ir/types.js';
import type { ModalityInput, ModalityOutput } from '../plugins/catalog-def.js';
import { declaresJsonContract } from './request-traits.js';

export type CapabilityAtom =
  | 'input:image'
  | 'input:audio'
  | 'input:video'
  | 'input:pdf'
  | 'output:image'
  | 'output:audio'
  | 'tool_call'
  | 'structured_output';

export interface RequestCapabilities {
  /** Sorted unique hard capability atoms required by this request. */
  all: readonly CapabilityAtom[];
  /** Input modalities appearing in message items (excluding tool_result). */
  inputModalities: readonly ModalityInput[];
  /** Input modalities appearing in the last user message only. */
  currentTurnInputModalities: readonly ModalityInput[];
  /** Input modalities appearing only in prior messages (or carried by session latch). */
  historyOnlyInputModalities: readonly ModalityInput[];
  /** Media inside tool_result items — soft preference only (ADR-0054 section 4). */
  toolResultModalities: readonly ModalityInput[];
  /** Requested output modalities beyond plain text. */
  outputModalities: readonly ModalityOutput[];
  /** True when the request declares tools or carries tool_call/tool_result history. */
  needsTools: boolean;
  /** True when the request declares a JSON contract (json_object / json_schema). */
  needsStructuredOutput: boolean;
  /** True when at least one hard capability atom is required. */
  hasHardRequirements: boolean;
  /** Deterministic sorted comma-joined key for SWRR cursor isolation. */
  fingerprint: string;
}

export type CapabilityMatchStatus = 'supported' | 'unknown' | 'unsupported';

export interface CapabilityVerdict {
  status: CapabilityMatchStatus;
  missing: CapabilityAtom[];
  unknown: CapabilityAtom[];
}

export interface CapabilityFilterResult {
  /** Eligible models: `confirmed` first, then `unknown`; `unsupported` removed. */
  eligible: ModelRegistration[];
  /** Models explicitly declaring every required capability. */
  confirmed: ModelRegistration[];
  /** Models with no missing capabilities and at least one undeclared capability. */
  unknown: ModelRegistration[];
  /** Models explicitly missing at least one required capability. */
  skipped: Array<{ model: ModelRegistration; missing: CapabilityAtom[] }>;
  /** Preferred pool for primary picks: `confirmed` when non-empty, else `unknown`. */
  primaryPool: ModelRegistration[];
}

export interface MediaDegradationResult {
  request: CanonicalRequest;
  degradedParts: number;
  degradedKinds: string[];
  canServe: boolean;
}

const INPUT_MOD_ORDER: readonly ModalityInput[] = ['image', 'audio', 'video', 'pdf'];
const OUTPUT_MOD_ORDER: readonly ModalityOutput[] = ['image', 'audio'];

function collectPartModalities(parts: readonly ContentPart[], out: Set<ModalityInput>): void {
  for (const part of parts) {
    if (part.type === 'image') {
      out.add('image');
    } else if (part.type === 'audio') {
      out.add('audio');
    } else if (part.type === 'video') {
      out.add('video');
    } else if (part.type === 'file') {
      if (part.source.kind === 'content') {
        collectPartModalities(part.source.parts, out);
      } else {
        out.add('pdf');
      }
    }
  }
}

function lastUserMessageIndex(input: readonly InputItem[]): number {
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    if (item && item.type === 'message' && item.role === 'user') return i;
  }
  return -1;
}

function buildRequestCapabilities(params: {
  inputSet: Set<ModalityInput>;
  currentSet: Set<ModalityInput>;
  toolResultSet: Set<ModalityInput>;
  outputSet: Set<ModalityOutput>;
  needsTools: boolean;
  needsStructuredOutput: boolean;
}): RequestCapabilities {
  const inputModalities = INPUT_MOD_ORDER.filter((m) => params.inputSet.has(m));
  const currentTurnInputModalities = INPUT_MOD_ORDER.filter((m) => params.currentSet.has(m));
  const historyOnlyInputModalities = inputModalities.filter((m) => !params.currentSet.has(m));
  const toolResultModalities = INPUT_MOD_ORDER.filter((m) => params.toolResultSet.has(m));
  const outputModalities = OUTPUT_MOD_ORDER.filter((m) => params.outputSet.has(m));

  const atoms = new Set<CapabilityAtom>();
  for (const m of inputModalities) atoms.add(`input:${m}` as CapabilityAtom);
  for (const m of outputModalities) atoms.add(`output:${m}` as CapabilityAtom);
  if (params.needsTools) atoms.add('tool_call');
  if (params.needsStructuredOutput) atoms.add('structured_output');

  const all = [...atoms].sort();
  return {
    all,
    inputModalities,
    currentTurnInputModalities,
    historyOnlyInputModalities,
    toolResultModalities,
    outputModalities,
    needsTools: params.needsTools,
    needsStructuredOutput: params.needsStructuredOutput,
    hasHardRequirements: all.length > 0,
    fingerprint: all.join(','),
  };
}

/** Extract normalized capability requirements from a canonical request. */
export function extractRequestCapabilities(request: CanonicalRequest): RequestCapabilities {
  const inputSet = new Set<ModalityInput>();
  const currentSet = new Set<ModalityInput>();
  const toolResultSet = new Set<ModalityInput>();
  const outputSet = new Set<ModalityOutput>();

  let needsTools = Boolean(request.tools?.length);
  const needsStructuredOutput = declaresJsonContract(request);
  const lastUserIdx = lastUserMessageIndex(request.input);

  for (let i = 0; i < request.input.length; i++) {
    const item = request.input[i]!;
    if (item.type === 'message') {
      collectPartModalities(item.content, inputSet);
      if (i === lastUserIdx) collectPartModalities(item.content, currentSet);
    } else if (item.type === 'tool_result') {
      needsTools = true;
      collectPartModalities(item.content, toolResultSet);
    } else if (item.type === 'tool_call') {
      needsTools = true;
    }
  }

  for (const mod of request.outputModalities ?? []) {
    if (mod === 'image' || mod === 'audio') outputSet.add(mod);
  }
  if (request.audioOutput) outputSet.add('audio');

  return buildRequestCapabilities({
    inputSet,
    currentSet,
    toolResultSet,
    outputSet,
    needsTools,
    needsStructuredOutput,
  });
}

/**
 * Union request capabilities with latched session capabilities.
 * Extra atoms absent from `currentTurnInputModalities` stay classified as
 * `historyOnlyInputModalities` so stateful sessions remember them without
 * misreporting them as current-turn media.
 */
export function mergeCapabilities(
  base: RequestCapabilities,
  extraAtoms?: readonly CapabilityAtom[],
): RequestCapabilities {
  if (!extraAtoms || extraAtoms.length === 0) return base;
  const inputSet = new Set<ModalityInput>(base.inputModalities);
  const currentSet = new Set<ModalityInput>(base.currentTurnInputModalities);
  const toolResultSet = new Set<ModalityInput>(base.toolResultModalities);
  const outputSet = new Set<ModalityOutput>(base.outputModalities);
  let needsTools = base.needsTools;
  let needsStructuredOutput = base.needsStructuredOutput;

  for (const atom of extraAtoms) {
    if (atom.startsWith('input:')) {
      inputSet.add(atom.slice('input:'.length) as ModalityInput);
    } else if (atom.startsWith('output:')) {
      outputSet.add(atom.slice('output:'.length) as ModalityOutput);
    } else if (atom === 'tool_call') {
      needsTools = true;
    } else if (atom === 'structured_output') {
      needsStructuredOutput = true;
    }
  }

  return buildRequestCapabilities({
    inputSet,
    currentSet,
    toolResultSet,
    outputSet,
    needsTools,
    needsStructuredOutput,
  });
}

function checkInputModality(model: ModelRegistration, mod: ModalityInput): CapabilityMatchStatus {
  if (mod === 'pdf') {
    if (model.compatibility?.chatFileInput === true) return 'supported';
  } else if (mod === 'audio') {
    if (model.compatibility?.chatAudioInput === true) return 'supported';
  }
  const declared = model.modalities?.input;
  if (Array.isArray(declared) && declared.length > 0) {
    return declared.includes(mod) ? 'supported' : 'unsupported';
  }
  return 'unknown';
}

function checkOutputModality(model: ModelRegistration, mod: ModalityOutput): CapabilityMatchStatus {
  if (mod === 'audio') {
    if (model.compatibility?.chatAudioOutput === true) return 'supported';
  }
  const declared = model.modalities?.output;
  if (Array.isArray(declared) && declared.length > 0) {
    return declared.includes(mod) ? 'supported' : 'unsupported';
  }
  return 'unknown';
}

function checkAtom(model: ModelRegistration, atom: CapabilityAtom): CapabilityMatchStatus {
  switch (atom) {
    case 'input:image':
      return checkInputModality(model, 'image');
    case 'input:audio':
      return checkInputModality(model, 'audio');
    case 'input:video':
      return checkInputModality(model, 'video');
    case 'input:pdf':
      return checkInputModality(model, 'pdf');
    case 'output:image':
      return checkOutputModality(model, 'image');
    case 'output:audio':
      return checkOutputModality(model, 'audio');
    case 'tool_call':
      return model.toolCall === true ? 'supported' : model.toolCall === false ? 'unsupported' : 'unknown';
    case 'structured_output':
      return model.structuredOutput === true
        ? 'supported'
        : model.structuredOutput === false
          ? 'unsupported'
          : 'unknown';
  }
}

/** Evaluate a single model against normalized request capabilities (tri-state). */
export function evaluateModelCapability(
  model: ModelRegistration,
  req: RequestCapabilities,
): CapabilityVerdict {
  if (!req.hasHardRequirements) {
    return { status: 'supported', missing: [], unknown: [] };
  }
  const missing: CapabilityAtom[] = [];
  const unknown: CapabilityAtom[] = [];
  for (const atom of req.all) {
    const verdict = checkAtom(model, atom);
    if (verdict === 'unsupported') missing.push(atom);
    else if (verdict === 'unknown') unknown.push(atom);
  }
  if (missing.length > 0) return { status: 'unsupported', missing, unknown };
  if (unknown.length > 0) return { status: 'unknown', missing, unknown };
  return { status: 'supported', missing, unknown };
}

function supportsAllToolResultMedia(model: ModelRegistration, mods: readonly ModalityInput[]): boolean {
  if (mods.length === 0) return false;
  return mods.every((m) => checkInputModality(model, m) === 'supported');
}

/**
 * Filter and order candidates by tri-state capability fit:
 *   confirmed (`supported`) first, `unknown` second, `unsupported` excluded.
 * Preserves existing pool ordering inside every bucket.
 *
 * When only `tool_result` media is present (no hard requirement), NO model is
 * excluded (ADR-0054 section 4); models declaring support are simply lifted to
 * the front.
 */
export function filterCapableModels(
  models: readonly ModelRegistration[],
  req?: RequestCapabilities,
): CapabilityFilterResult {
  if (!req || !req.hasHardRequirements) {
    if (req && req.toolResultModalities.length > 0 && models.length > 1) {
      const preferred: ModelRegistration[] = [];
      const rest: ModelRegistration[] = [];
      for (const m of models) {
        if (supportsAllToolResultMedia(m, req.toolResultModalities)) preferred.push(m);
        else rest.push(m);
      }
      if (preferred.length > 0 && rest.length > 0) {
        const eligible = [...preferred, ...rest];
        return { eligible, confirmed: preferred, unknown: rest, skipped: [], primaryPool: preferred };
      }
    }
    return {
      eligible: [...models],
      confirmed: [...models],
      unknown: [],
      skipped: [],
      primaryPool: [...models],
    };
  }

  const confirmed: ModelRegistration[] = [];
  const unknown: ModelRegistration[] = [];
  const skipped: Array<{ model: ModelRegistration; missing: CapabilityAtom[] }> = [];

  for (const model of models) {
    const verdict = evaluateModelCapability(model, req);
    if (verdict.status === 'supported') confirmed.push(model);
    else if (verdict.status === 'unknown') unknown.push(model);
    else skipped.push({ model, missing: verdict.missing });
  }

  const sortToolMedia = (list: ModelRegistration[]): ModelRegistration[] => {
    if (!req.toolResultModalities.length || list.length <= 1) return list;
    const preferred: ModelRegistration[] = [];
    const rest: ModelRegistration[] = [];
    for (const m of list) {
      if (supportsAllToolResultMedia(m, req.toolResultModalities)) preferred.push(m);
      else rest.push(m);
    }
    return preferred.length > 0 && rest.length > 0 ? [...preferred, ...rest] : list;
  };

  const orderedConfirmed = sortToolMedia(confirmed);
  const orderedUnknown = sortToolMedia(unknown);
  const eligible = [...orderedConfirmed, ...orderedUnknown];
  const primaryPool = orderedConfirmed.length > 0 ? orderedConfirmed : orderedUnknown;
  return { eligible, confirmed: orderedConfirmed, unknown: orderedUnknown, skipped, primaryPool };
}

/** True iff every missing capability atom is a media input/output axis (never tools / structured_output). */
export function isMediaOnlyMismatch(missing: readonly CapabilityAtom[]): boolean {
  return missing.length > 0 && missing.every((atom) => atom.startsWith('input:') || atom.startsWith('output:'));
}

/** Human-readable label for a capability atom (used in 400 messages and skip traces). */
export function formatCapabilityName(atom: CapabilityAtom): string {
  switch (atom) {
    case 'input:image': return 'image input';
    case 'input:audio': return 'audio input';
    case 'input:video': return 'video input';
    case 'input:pdf': return 'pdf/file input';
    case 'output:image': return 'image output';
    case 'output:audio': return 'audio output';
    case 'tool_call': return 'tool calling';
    case 'structured_output': return 'structured output';
  }
}

/** Stable skip/error code for missing capabilities (first atom drives the code). */
export function capabilitySkipCode(missing: readonly CapabilityAtom[]): string {
  if (missing.length === 0) return 'model_capability_mismatch';
  const first = missing[0]!;
  switch (first) {
    case 'input:image': return 'model_capability_image';
    case 'input:audio': return 'model_capability_audio';
    case 'input:video': return 'model_capability_video';
    case 'input:pdf': return 'model_capability_pdf';
    case 'output:image': return 'model_capability_output_image';
    case 'output:audio': return 'model_capability_output_audio';
    case 'tool_call': return 'model_capability_tool_call';
    case 'structured_output': return 'model_capability_structured_output';
  }
}

/** Format a concise human-readable list of capability atoms. */
export function formatCapabilityList(atoms: readonly CapabilityAtom[]): string {
  return atoms.map(formatCapabilityName).join(', ');
}

function unsupportedMediaSets(
  model: ModelRegistration,
  wire: ProtocolId,
): { input: Set<'image' | 'audio' | 'video' | 'file'>; output: Set<ModalityOutput> } {
  const effective = resolveEffectiveCapabilities(wire, model);
  const input = new Set<'image' | 'audio' | 'video' | 'file'>();
  if (!effective.parts.image || checkInputModality(model, 'image') === 'unsupported') input.add('image');
  if (!effective.parts.audio || checkInputModality(model, 'audio') === 'unsupported') input.add('audio');
  if (!effective.parts.video || checkInputModality(model, 'video') === 'unsupported') input.add('video');
  if (!effective.parts.file || checkInputModality(model, 'pdf') === 'unsupported') input.add('file');

  const output = new Set<ModalityOutput>();
  if (!effective.outputModalities.image || checkOutputModality(model, 'image') === 'unsupported') {
    output.add('image');
  }
  if (!effective.outputModalities.audio || checkOutputModality(model, 'audio') === 'unsupported') {
    output.add('audio');
  }
  return { input, output };
}

function placeholderTextFor(
  part: Extract<ContentPart, { type: 'image' | 'audio' | 'video' | 'file' }>,
  modelId: string,
): string {
  if (part.type === 'file' && part.filename) {
    return `[file (${part.filename}) omitted: model '${modelId}' does not support file input; do not fabricate its contents]`;
  }
  return `[${part.type} omitted: model '${modelId}' does not support ${part.type} input; do not fabricate its contents]`;
}

function degradeParts(
  parts: readonly ContentPart[],
  unsupportedInput: ReadonlySet<'image' | 'audio' | 'video' | 'file'>,
  modelId: string,
  stats: { degradedParts: number; kinds: Set<string>; unsafeProjection: boolean },
): ContentPart[] {
  let changed = false;
  const next: ContentPart[] = [];
  for (const part of parts) {
    if (part.type === 'file' && part.source.kind === 'content') {
      const nested = degradeParts(part.source.parts, unsupportedInput, modelId, stats);
      if (nested !== part.source.parts) {
        changed = true;
        // Flattening a marked document changes the position of its boundary.
        // Refuse this fallback rather than move or duplicate the client's marker.
        if (part.cache || part.vendor?.['anthropic-messages']?.citations !== undefined) {
          stats.unsafeProjection = true;
          return parts as ContentPart[];
        }
        if (part.context) {
          const label = part.filename ? ` (${part.filename})` : '';
          next.push({ type: 'text', text: `[Document context${label}]: ${part.context}` });
        }
        for (const n of nested) next.push(n);
      } else {
        next.push(part);
      }
      continue;
    }
    if (
      (part.type === 'image' || part.type === 'audio' || part.type === 'video' || part.type === 'file') &&
      unsupportedInput.has(part.type)
    ) {
      changed = true;
      if (part.type === 'file' && part.vendor?.['anthropic-messages']?.citations !== undefined) {
        stats.unsafeProjection = true;
        return parts as ContentPart[];
      }
      if (part.type === 'file' && part.context) next.push({ type: 'text', text: part.context });
      stats.degradedParts += 1;
      stats.kinds.add(part.type === 'file' ? 'input:pdf' : `input:${part.type}`);
      const replacement: TextPart = {
        type: 'text',
        text: placeholderTextFor(part, modelId),
        ...(part.cache ? { cache: part.cache } : {}),
      };
      next.push(replacement);
      continue;
    }
    next.push(part);
  }
  return changed ? next : (parts as ContentPart[]);
}

function hasUnsupportedInputInParts(
  parts: readonly ContentPart[],
  unsupportedInput: ReadonlySet<'image' | 'audio' | 'video' | 'file'>,
): boolean {
  for (const part of parts) {
    if (part.type === 'file' && part.source.kind === 'content') {
      if (hasUnsupportedInputInParts(part.source.parts, unsupportedInput)) return true;
      continue;
    }
    if (
      (part.type === 'image' || part.type === 'audio' || part.type === 'video' || part.type === 'file') &&
      unsupportedInput.has(part.type)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Gracefully degrade unsupported media on a CLONE of `request` when no capable
 * model exists anywhere in the allowed pools.
 *
 * Rules:
 *   - Never mutates the caller's `CanonicalRequest` or session snapshots.
 *   - Preserves `cache` breakpoints on every replaced text part (cache gate).
 *   - Recursively preserves text and `context` inside `file.source.kind === 'content'`.
 *   - Does NOT touch `tool_result` items — ADR-0054 section 4 encoders own those.
 *   - Non-media capabilities (`tool_call`, `structured_output`) are never degraded.
 */
export function degradeUnsupportedMediaForModel(
  request: CanonicalRequest,
  model: ModelRegistration,
  wire: ProtocolId,
  mode: CapabilityMediaFallbackPolicy,
): MediaDegradationResult {
  if (mode === 'refuse') {
    return { request, degradedParts: 0, degradedKinds: [], canServe: false };
  }
  const { input: unsupportedInput, output: unsupportedOutput } = unsupportedMediaSets(model, wire);
  const lastUserIdx = lastUserMessageIndex(request.input);

  const hasCurrentOutputMismatch =
    Boolean(request.audioOutput && unsupportedOutput.has('audio')) ||
    Boolean(request.outputModalities?.some((m) => (m === 'image' || m === 'audio') && unsupportedOutput.has(m)));

  if (mode === 'history_only') {
    if (hasCurrentOutputMismatch) {
      return { request, degradedParts: 0, degradedKinds: [], canServe: false };
    }
    const lastUser = lastUserIdx >= 0 ? request.input[lastUserIdx] : undefined;
    if (lastUser && lastUser.type === 'message' && hasUnsupportedInputInParts(lastUser.content, unsupportedInput)) {
      return { request, degradedParts: 0, degradedKinds: [], canServe: false };
    }
  }

  const stats = { degradedParts: 0, kinds: new Set<string>(), unsafeProjection: false };
  let inputChanged = false;
  const nextInput = request.input.map((item) => {
    if (item.type !== 'message') return item;
    const degradedContent = degradeParts(item.content, unsupportedInput, model.id, stats);
    if (degradedContent === item.content) return item;
    inputChanged = true;
    return { ...item, content: degradedContent };
  });
  if (stats.unsafeProjection) {
    return { request, degradedParts: 0, degradedKinds: [], canServe: false };
  }

  let nextOutputModalities = request.outputModalities;
  let nextAudioOutput = request.audioOutput;
  let outputChanged = false;

  if (request.outputModalities?.length) {
    const kept: Array<'text' | 'image' | 'audio'> = [];
    for (const mod of request.outputModalities) {
      if ((mod === 'image' || mod === 'audio') && unsupportedOutput.has(mod)) {
        outputChanged = true;
        stats.degradedParts += 1;
        stats.kinds.add(`output:${mod}`);
      } else {
        kept.push(mod);
      }
    }
    if (outputChanged) {
      nextOutputModalities = kept.length > 0 ? kept : ['text'];
    }
  }
  if (request.audioOutput && unsupportedOutput.has('audio')) {
    outputChanged = true;
    stats.degradedParts += 1;
    stats.kinds.add('output:audio');
    nextAudioOutput = undefined;
  }

  if (!inputChanged && !outputChanged) {
    return { request, degradedParts: 0, degradedKinds: [], canServe: true };
  }

  const degradedRequest: CanonicalRequest = {
    ...request,
    input: inputChanged ? nextInput : request.input,
    ...(outputChanged ? { outputModalities: nextOutputModalities, audioOutput: nextAudioOutput } : {}),
  };
  if (outputChanged && nextAudioOutput === undefined) {
    delete degradedRequest.audioOutput;
  }

  return {
    request: degradedRequest,
    degradedParts: stats.degradedParts,
    degradedKinds: [...stats.kinds].sort(),
    canServe: true,
  };
}
