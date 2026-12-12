import type { CanonicalRequest, InputItem } from '../ir/types.js';
import type { RequestPurpose, RequestPurposeSource } from '../types/router.js';
import { UNKNOWN_CLIENT_FAMILY_ID } from '../utils/client-families.js';

/**
 * Explicit purpose claim. A client that knows its helper call is not a
 * conversation can say so; an unknown value is ignored (the registry still
 * decides), never coerced into a purpose.
 */
export const PURPOSE_HINT_HEADER = 'x-ocr-purpose';

const PURPOSES: Record<RequestPurpose, true> = {
  chat: true,
  compaction: true,
  title: true,
  classification: true,
  other: true,
};

function isPurpose(value: string | undefined): value is RequestPurpose {
  return value !== undefined && Object.hasOwn(PURPOSES, value);
}

export interface RequestPurposeVerdict {
  purpose: RequestPurpose;
  /** `chat` is the only stateful purpose. Everything else is a helper call. */
  stateful: boolean;
  source: RequestPurposeSource;
}

/** Flatten one input item to the text a template can match. Tool items and
 *  reasoning carry no prompt text for this purpose. */
function itemText(item: InputItem): string {
  if (item.type !== 'message') return '';
  const parts = item.content.map((part) => {
    if (part.type === 'text' || part.type === 'refusal') return part.text;
    return '';
  });
  return parts.filter(Boolean).join('\n');
}

function promptText(request: CanonicalRequest): string {
  const texts: string[] = [];
  if (request.instructions) texts.push(request.instructions);
  for (const item of request.input) {
    if (item.type !== 'message') continue;
    const text = itemText(item);
    if (!text) continue;
    // System/developer prompts carry the helper instruction; user text is the
    // fallback when a client sends the template as the user turn (OpenCode's
    // title/summary calls do). Assistant/tool history is never a template.
    if (item.role === 'system' || item.role === 'developer' || item.role === 'user') {
      texts.push(text);
    }
  }
  return texts.join('\n\n');
}

/**
 * Closed registry: a purpose is only inferred for a client family we KNOW,
 * from a template that family actually emits. An unknown family or an
 * unmatched prompt stays `chat` — a real one-shot question must never be
 * silently dropped from session state.
 */
interface PurposeTemplate {
  family: string;
  purpose: Exclude<RequestPurpose, 'chat'>;
  match: RegExp;
}

const TEMPLATES: readonly PurposeTemplate[] = [
  // Claude Code compaction / title generation.
  {
    family: 'claude-code',
    purpose: 'compaction',
    match: /detailed summary of the conversation so far|context checkpoint compaction/i,
  },
  {
    family: 'claude-code',
    purpose: 'title',
    match: /generate a concise[^\n]*title|sentence-case title/i,
  },
  // Claude Code's stage-1 blocking guard. It is a fixed no-tools side call
  // carrying the main `cc_` session id but explicitly selecting a smaller
  // model, so treating it as a conversation turn fabricated a model switch on
  // every guard/main pair. The prompt is the guard's own instruction text.
  {
    family: 'claude-code',
    purpose: 'classification',
    match: /err on the side of blocking|stage 1 does not apply user intent/i,
  },
  // OpenCode helper calls. These are the fixed templates the client emits for
  // task titles and step summaries.
  {
    family: 'opencode',
    purpose: 'title',
    match: /provide a short, helpful task name|generate a (?:concise|short)[^\n]*title/i,
  },
  // omp names sessions with `You name coding-agent sessions.` and wraps the
  // source turn in `<user>`/`<chat>`; the title call offers no tools.
  {
    family: 'omp',
    purpose: 'title',
    match: /you name coding-agent sessions|write a 3-6 word title/i,
  },
  // The console's own Playground auto-title call (`TITLE_SYSTEM` in
  // frontend/src/pages/PlaygroundPage.tsx): no tools, no session id. A served
  // copy of the console that predates its `x-ocr-purpose` claim still names a
  // conversation, and an unclassified title call minted a second session
  // beside it. The claim is the contract; this template is the fallback.
  {
    family: 'playground',
    purpose: 'title',
    match: /you name chat conversations/i,
  },
  {
    family: 'opencode',
    purpose: 'compaction',
    match: /summarize the following[^\n]*(?:sequence|conversation)|summary of the conversation/i,
  },
  // Codex / ChatGPT compaction checkpoint.
  {
    family: 'codex',
    purpose: 'compaction',
    match: /context checkpoint compaction|create a detailed summary/i,
  },
];

function explicitPurpose(
  request: CanonicalRequest,
  headers?: Record<string, string | string[] | undefined>
): RequestPurpose | undefined {
  const claimed = request.routerOptions?.purpose;
  if (isPurpose(claimed)) return claimed;
  if (!headers) return undefined;
  const header = (name: string): string => {
    const raw = headers[name] ?? headers[name.toLowerCase()];
    return ((Array.isArray(raw) ? raw[0] : raw) ?? '').trim().toLowerCase();
  };
  const value = header(PURPOSE_HINT_HEADER);
  if (isPurpose(value)) return value;
  // dsh marks its compaction call on the wire; Claude Code's newer opt-in
  // request-class header names the same helper class (and side calls).
  if (header('x-deepseek-harness-compact') === '1' || header('x-deepseek-harness-compact') === 'true') {
    return 'compaction';
  }
  const requestClass = header('x-claude-code-request-class');
  if (requestClass === 'main') return 'chat';
  if (requestClass === 'compaction') return 'compaction';
  if (requestClass === 'auxiliary' || requestClass === 'side_reply') return 'other';
  // Grok's post-turn summary carries the session's id with a conv id of its
  // own ("turn-summary-…"); a turn sends both alike. Treating the summary as
  // a turn would write its short answer into the conversation's history and
  // allocate a turn for it. The wire signal is exact, so no prompt template.
  const grokSession = header('x-grok-session-id');
  const grokConv = header('x-grok-conv-id');
  if (grokSession && grokConv && grokSession !== grokConv) return 'other';
  return undefined;
}

/**
 * Classify one request.
 *
 * Precedence: explicit client claim → known client-family template → `chat`.
 * A template never overrides a client's own claim, and an unknown/ambiguous
 * request is stateful on purpose (failing toward a session is visible; failing
 * toward stateless silently loses routing state).
 */
export function classifyRequestPurpose(
  request: CanonicalRequest,
  headers?: Record<string, string | string[] | undefined>,
  clientFamily?: string
): RequestPurposeVerdict {
  const explicit = explicitPurpose(request, headers);
  if (explicit) {
    return { purpose: explicit, stateful: explicit === 'chat', source: 'explicit' };
  }

  // Helper calls are emitted without tool definitions. A request that offers
  // tools is an agent turn even when its shorthand prompt looks like a title.
  if (!request.tools?.length && clientFamily && clientFamily !== UNKNOWN_CLIENT_FAMILY_ID) {
    const text = promptText(request);
    if (text) {
      for (const template of TEMPLATES) {
        if (template.family === clientFamily && template.match.test(text)) {
          return { purpose: template.purpose, stateful: false, source: 'template' };
        }
      }
    }
  }

  return { purpose: 'chat', stateful: true, source: 'default' };
}
