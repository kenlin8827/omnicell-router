import type { ModelServicePlugin } from '../../plugins/types.js';
import type { ProviderConfig } from '../../config/types.js';
import type { CanonicalRequest, CanonicalResponse, InputItem, ReasoningItem, StreamEvent } from '../../ir/types.js';
import { chatResponseToIR, irToChatRequest } from '../../ir/adapters/openai-chat.js';
import { ChatStreamDecoder } from '../../ir/adapters/openai-chat-stream.js';
import { degradePortableChatTools } from '../../ir/portable-chat-compat.js';
import type { LLMProvider, UpstreamEventContext, CallCredential } from '../base.js';
import type { ModelRegistration } from '../../config/types.js';

/**
 * Degrade a canonical request to what the versioned plugin Chat contract can
 * express. Plugin compat lives HERE and only here: the canonical IR and the
 * three core protocols stay strict, so the boundary a plugin exposes is the one
 * place allowed to be lossy — and only for OUTPUT-SHAPING preferences.
 *
 *  - A reasoning ITEM's `summary` is prompt-bearing, so it is FOLDED into the
 *    item text (which the Chat adapter already renders into `reasoning_content`)
 *    rather than dropped.
 *  - `text.verbosity`, `reasoning.summary`, `reasoning.include` and the
 *    Responses `include` list ask for output the Chat contract has no field to
 *    carry; they are dropped here instead of failing the whole request.
 *  - Hosted/builtin tools and custom freeform tools have no portable Chat
 *    shape; they are dropped while ordinary function tools keep working.
 *
 * Signed reasoning, cache markers, unrecognized controls and non-tool refusals
 * still reach the standard `openai-chat` gate unchanged and fail visibly. The
 * input is never mutated: capture and the session chain keep the canonical
 * request, and only the rendered wire sees the degraded copy.
 */
export function toPluginChatRequest(ir: CanonicalRequest): CanonicalRequest {
  const out: CanonicalRequest = { ...ir, input: ir.input.map(foldReasoningSummary) };
  delete out.include;
  if (out.text) {
    const text = { ...out.text };
    delete text.verbosity;
    if (Object.keys(text).length > 0) out.text = text;
    else delete out.text;
  }
  if (out.reasoning) {
    const reasoning = { ...out.reasoning };
    delete reasoning.summary;
    delete reasoning.include;
    if (Object.keys(reasoning).length > 0) out.reasoning = reasoning;
    else delete out.reasoning;
  }
  const degraded = degradePortableChatTools(out);
  return degraded.dropped.length > 0 ? degraded.request : out;
}

function foldReasoningSummary(item: InputItem): InputItem {
  if (item.type !== 'reasoning' || !item.summary?.length) return item;
  const merged: ReasoningItem = { ...item };
  delete merged.summary;
  const text = [item.text, ...item.summary]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join('\n');
  if (text) merged.text = text;
  else delete merged.text;
  return merged;
}

/**
 * Versioned model-service plugins expose Chat as their EXTERNAL contract.
 * This is the only core-owned Chat bridge on a non-Chat wire; orchestration and
 * every built-in provider remain canonical throughout. The request is degraded
 * to the plugin Chat shape (`toPluginChatRequest`) and then gated against the
 * STANDARD openai-chat contract, so plugin compat never widens that contract.
 */
export function createPluginProvider(
  plugin: ModelServicePlugin,
  config: ProviderConfig,
): LLMProvider {
  const provider = plugin.createProvider(config);
  // The knob is a WIRE-scoped fact, not a core-wire one: `plugin-wires.ts` gives
  // every plugin wire `PLUGIN_CHAT = OPENAI_CHAT`, whose `midConversationSystem`
  // promise a plugin host may not honour. Dropping `compatibility` here left
  // `foldMidConversationSystem` unreachable on exactly the wires that most need it
  // (ADR-0051 §4). Same precedence as every core executor: model over provider.
  const compatibility = (model: ModelRegistration) => model.compatibility ?? config.compatibility;
  return {
    name: provider.name,
    supportsStreaming: () => typeof provider.createStream === 'function',
    async createCompletion(
      request: CanonicalRequest,
      model: ModelRegistration,
      upstreamEventContext?: UpstreamEventContext,
      credential?: CallCredential,
      sessionId?: string,
      signal?: AbortSignal,
    ): Promise<CanonicalResponse> {
      const response = await provider.createCompletion(
        irToChatRequest(toPluginChatRequest(request), model.upstreamModel, {
          carrierExtensions: false,
          compatibility: compatibility(model),
        }),
        model,
        upstreamEventContext,
        credential,
        sessionId,
        signal,
      );
      return chatResponseToIR(response);
    },
    async createStream(
      request: CanonicalRequest,
      model: ModelRegistration,
      upstreamEventContext?: UpstreamEventContext,
      credential?: CallCredential,
      sessionId?: string,
      signal?: AbortSignal,
    ): Promise<AsyncIterable<StreamEvent>> {
      if (!provider.createStream) throw new Error(`Plugin provider '${provider.name}' has no stream executor`);
      const stream = await provider.createStream(
        irToChatRequest(toPluginChatRequest(request), model.upstreamModel, {
          carrierExtensions: false,
          compatibility: compatibility(model),
        }),
        model,
        upstreamEventContext,
        credential,
        sessionId,
        signal,
      );
      return {
        async *[Symbol.asyncIterator]() {
          const decoder = new ChatStreamDecoder();
          for await (const chunk of stream) yield* decoder.push(chunk);
          yield* decoder.finish();
        },
      };
    },
  };
}
