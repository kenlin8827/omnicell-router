import type { ModelServicePlugin } from '../../plugins/types.js';
import type { ProviderConfig } from '../../config/types.js';
import type { CanonicalRequest, CanonicalResponse, StreamEvent } from '../../ir/types.js';
import { chatResponseToIR, irToChatRequest } from '../../ir/adapters/openai-chat.js';
import { ChatStreamDecoder } from '../../ir/adapters/openai-chat-stream.js';
import { degradePortableChatRequest } from '../../ir/portable-chat-compat.js';
import type { LLMProvider, UpstreamEventContext, CallCredential } from '../base.js';
import type { ModelRegistration } from '../../config/types.js';

/**
 * Degrade a canonical request to what the versioned plugin Chat contract can
 * express. Plugin compat lives HERE and only here: the canonical IR and the
 * four core protocols stay strict, so the boundary a plugin exposes is the one
 * place allowed to be lossy — and only for OUTPUT-SHAPING preferences. The
 * projection itself is the shared portable boundary
 * (`ir/portable-chat-compat.ts:degradePortableChatRequest`), so this bridge and
 * the core chat/anthropic/gemini executors can never drift apart:
 *
 *  - A reasoning ITEM's `summary` is prompt-bearing, so it is FOLDED into the
 *    item text (which the Chat adapter already renders into `reasoning_content`)
 *    rather than dropped.
 *  - `text.verbosity`, `reasoning.summary`, `reasoning.include`, the Responses
 *    `include` list and Gemini's output-shaping `thinkingConfig.includeThoughts`
 *    ask for output the Chat contract has no field to carry; they are dropped
 *    here instead of failing the whole request.
 *  - Hosted/builtin tools and custom freeform tools have no portable Chat
 *    shape; they are dropped while ordinary function tools keep working.
 *
 * Signed reasoning, unrecognized controls and non-tool refusals still reach the
 * standard `openai-chat` gate unchanged and fail visibly; cache controls follow
 * the gate's native/dropped/refused tiers (ADR-0053). The input is never
 * mutated: capture and the session chain keep the canonical request, and only
 * the rendered wire sees the degraded copy.
 */
export function toPluginChatRequest(ir: CanonicalRequest): CanonicalRequest {
  return degradePortableChatRequest(ir, 'openai-chat').request;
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
          model,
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
          model,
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
