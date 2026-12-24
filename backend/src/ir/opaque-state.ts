import type { InputItem, ProtocolId, ReasoningItem, ToolCallItem } from './types.js';
import { capabilitiesFor } from './capabilities.js';
import { hasForeignSignature, stripContentPartSignatures } from './signature-issuer.js';

export interface StripOpaqueStateOptions {
  /**
   * True when the serving deployment (model / provider / upstreamModel /
   * endpoint / credential) differs from the one that minted the opaque state.
   * Even within the SAME protocol family, a different deployment cannot verify
   * another deployment's thinking signature or encrypted blob, so all opaque
   * fields are stripped rather than relayed into a 400 Invalid signature.
   */
  deploymentChanged?: boolean;
}

/**
 * Strip opaque state that the target wire cannot verify. Target-native state
 * is restored from the native-chain snapshot only after this pass.
 */
export function stripForeignOpaqueState(
  input: InputItem[],
  target: ProtocolId,
  options: StripOpaqueStateOptions = {},
): InputItem[] {
  const caps = capabilitiesFor(target);
  const deploymentChanged = options.deploymentChanged === true;
  let changed = false;
  const out: InputItem[] = [];
  for (const item of input) {
    if (item.type === 'reasoning') {
      const foreign = hasForeignSignature(item, target);
      const stripAll = !caps.reasoningSignature || foreign || deploymentChanged;
      const stripSignature = stripAll || target === 'openai-responses';
      const stripEncrypted = stripAll || target === 'google-gemini';
      if (!stripSignature && !stripEncrypted) {
        out.push(item);
        continue;
      }
      changed = true;
      const { id, signature, encrypted, issuer, ...rest } = item;
      const nextSignature = stripSignature ? undefined : signature;
      const nextEncrypted = stripEncrypted ? undefined : encrypted;
      // A reasoning item id (such as an OpenAI Responses `rs_...` handle) is
      // deployment-scoped opaque state: stripping all opaque fields for a
      // foreign wire or a deployment switch must drop the id too so a new
      // Responses deployment is never handed an `rs_` id minted elsewhere.
      const keepId = !stripAll && id !== undefined;
      const next: ReasoningItem = {
        ...rest,
        ...(keepId ? { id } : {}),
        ...(nextSignature !== undefined ? { signature: nextSignature } : {}),
        ...(nextEncrypted !== undefined ? { encrypted: nextEncrypted } : {}),
        ...(nextSignature !== undefined || nextEncrypted !== undefined
          ? (issuer !== undefined ? { issuer } : {})
          : {}),
      };
      // Keep the item when ANY prompt-bearing or still-valid opaque payload remains:
      // an own-issuer Responses reasoning item can be encrypted-only (no text/summary),
      // and dropping it would silently lose replayable native state (ADR-0062 §4/§6).
      if (next.text || next.summary?.length || next.signature || next.encrypted) out.push(next);
      continue;
    }
    if (item.type === 'tool_call') {
      const stripSignature = item.signature !== undefined && (
        hasForeignSignature(item, target) || target === 'openai-responses' || !caps.toolCallSignature || deploymentChanged
      );
      if (!stripSignature) {
        if (item.issuer !== undefined && item.signature === undefined) {
          changed = true;
          const { issuer: _issuer, ...rest } = item;
          out.push(rest as ToolCallItem);
        } else {
          out.push(item);
        }
        continue;
      }
      changed = true;
      const { signature: _signature, issuer: _issuer, ...rest } = item;
      out.push(rest as ToolCallItem);
      continue;
    }
    if (item.type === 'message' || item.type === 'tool_result') {
      if (target === 'google-gemini' && !deploymentChanged) {
        out.push(item);
        continue;
      }
      const parts = stripContentPartSignatures(item.content);
      if (parts.stripped === 0) {
        out.push(item);
        continue;
      }
      changed = true;
      out.push({ ...item, content: parts.content });
      continue;
    }
    out.push(item);
  }
  return changed ? out : input;
}
