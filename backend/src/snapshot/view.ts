import type { CanonicalRequest, ToolDef } from '../ir/types.js';
import type { SnapshotRequestView } from './types.js';

/**
 * Freeze the pre-compression request into a private, transport-neutral view.
 *
 * Called at the pipeline seam AFTER tool-pair repair and BEFORE compression:
 * repairs make the history forwardable (a dangling tool result is refused
 * upstream), while compression rewrites tool outputs in place — a handoff must
 * carry what the client meant, not a lossy projection the gateway applied for
 * this particular upstream.
 *
 * The result is a DEEP CLONE the store owns: it offloads inline media by
 * rewriting `source.data` in place, so passing the live request would corrupt
 * the request still being served.
 *
 * Stripping `cache` / `vendor` happens here (not only in the store) so the
 * clone is minimal from the moment it exists.
 */
export function snapshotRequestViewOf(r: CanonicalRequest): SnapshotRequestView {
  const input = structuredClone(r.input);
  for (const item of input) {
    const rec = item as unknown as Record<string, unknown>;
    delete rec.cache;
    delete rec.vendor;
    if (Array.isArray(rec.content)) {
      for (const part of rec.content as Record<string, unknown>[]) delete part.cache;
    }
  }
  return {
    model: r.model,
    ...(r.instructions !== undefined ? { instructions: r.instructions } : {}),
    input,
    ...(r.tools ? { tools: stripTools(r.tools) } : {}),
    ...(r.toolChoice ? { toolChoice: structuredClone(r.toolChoice) } : {}),
    ...(r.parallelToolCalls !== undefined ? { parallelToolCalls: r.parallelToolCalls } : {}),
    ...(r.generation ? { generation: structuredClone(r.generation) } : {}),
    ...(r.text ? { text: structuredClone(r.text) } : {}),
    ...(r.reasoning
      ? {
          reasoning: {
            ...(r.reasoning.effort !== undefined ? { effort: r.reasoning.effort } : {}),
            ...(r.reasoning.budgetTokens !== undefined ? { budgetTokens: r.reasoning.budgetTokens } : {}),
          },
        }
      : {}),
  };
}

function stripTools(tools: readonly ToolDef[]): ToolDef[] {
  return structuredClone(tools as ToolDef[]).map((t) => {
    const rec = t as unknown as Record<string, unknown>;
    delete rec.cache;
    delete rec.vendor;
    const fn = rec.function as Record<string, unknown> | undefined;
    if (fn) delete fn.cache;
    return t;
  });
}
