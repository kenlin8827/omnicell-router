import { capabilitiesFor } from './capabilities.js';
import type { CanonicalRequest, ProtocolId, ToolDef } from './types.js';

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
