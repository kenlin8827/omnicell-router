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

/**
 * The prompt blocks a template may match against, kept SEPARATE.
 *
 * Matching a joined string makes the join separator part of the haystack: a system
 * block ending "respond with text only." followed by a user block starting "Do not call
 * any tools" would satisfy the compaction template's "both clauses" requirement even
 * though neither block contains the instruction. A template describes ONE block the
 * client emits, so one block is what it may look at.
 */
function promptBlocks(request: CanonicalRequest): string[] {
  const blocks: string[] = [];
  if (request.instructions) blocks.push(request.instructions);
  // System/developer instructions carry the helper template itself; a
  // client that keeps them as message items instead of `instructions` must
  // match too.
  let lastUser: InputItem | undefined;
  for (const item of request.input) {
    if (item.type !== 'message') continue;
    if (item.role === 'system' || item.role === 'developer') {
      const text = itemText(item);
      if (text) blocks.push(text);
    } else if (item.role === 'user') {
      // Only the LAST user message: a template describes the instruction this
      // request carries now. Reading the whole history re-classifies a real agent
      // turn as a helper call as soon as the conversation quotes a helper prompt —
      // Claude Code keeps its compaction request in the resumed transcript, so a
      // history-wide match would have silently stopped allocating turns for every
      // post-compaction request.
      lastUser = item;
    }
  }
  const lastText = lastUser ? itemText(lastUser) : '';
  if (lastText) blocks.push(lastText);
  return blocks;
}

/** The block a template matched, or `undefined`. */
function matchTemplate(
  blocks: readonly string[],
  match: RegExp,
): string | undefined {
  for (const block of blocks) {
    // `lastIndex` is only meaningful on a `g`/`y` regex; resetting keeps a shared
    // template object safe across requests either way.
    match.lastIndex = 0;
    if (match.test(block)) return block;
  }
  return undefined;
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
  /**
   * `true` when the helper call still declares tool definitions. Claude Code's
   * ghost-text suggester, its recap and its compaction summarizer re-send the
   * agent's tool list with the whole history while asking for prose only, so a
   * tools-are-present veto would leave them stateful — and each one then minted
   * a turn (measured: suggestion 6, recap 5, compaction 33 of 48 phantom
   * turns). A template may only open that door when it names a fixed
   * instruction the family actually emits.
   */
  allowTools?: boolean;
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
  // Claude Code 2.1.325+ names a session with a fixed no-tools call that wraps
  // the source turn in `<session>` and ends with this language directive; the
  // older templates above never matched it, so every title call allocated a
  // turn of its own (measured: 12 of 42 turns in one production session).
  {
    family: 'claude-code',
    purpose: 'title',
    match: /write the title in the predominant language of the session/i,
  },
  // Claude Code's security monitor runs before an action the agent proposes.
  // Same session id, no tools, two messages, `max_tokens: 2112` — a verdict
  // about the conversation, never a turn of it.
  {
    family: 'claude-code',
    purpose: 'classification',
    match: /you are a security monitor for autonomous ai coding agents/i,
  },
  // Claude Code's compaction summarizer (2.1.325 wording). It re-sends the whole
  // history and only writes a summary, so it is not a turn — and leaving it
  // stateful made the post-compaction request look like a shrink
  // (`ambiguous_compaction`) on every compaction cycle.
  {
    family: 'claude-code',
    purpose: 'compaction',
    // Both clauses must land in the SAME block: `respond with text only` alone is the
    // legitimate compaction trigger a user may also quote in their CLAUDE.md.
    match: /respond with text only\.?\s+do not call any tools/i,
    allowTools: true,
  },
  // Claude Code's ghost-text suggester re-sends the full history to propose what
  // the user might type next, and the "stepped away" recap re-sends it to
  // summarize. Both read the conversation without continuing it.
  {
    family: 'claude-code',
    purpose: 'other',
    match: /\[suggestion mode:|the user stepped away and is coming back/i,
    allowTools: true,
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
  // omp localizes that title template: the zh-CN call opens with its
  // localized heading and asks for a short Chinese session title.
  {
    family: 'omp',
    purpose: 'title',
    match: /会话标题生成|用中文生成一个简短的会话标题/,
  },
  // omp labels delegated subagent work in the same `<title>` format; the
  // assignment rides the next user message, so the call is no conversation
  // turn (measured: three calls stamped with only the subagent's label id).
  {
    family: 'omp',
    purpose: 'title',
    match: /label the delegated work in the next user message/i,
  },
  // omp's background-job helpers: the shell-command explainer and the live
  // status widget designer. Both call a fresh request-scoped id (never the
  // conversation's), so a missing template made each one a phantom session;
  // the widget call declares a `respond` tool, hence `allowTools` — a tools
  // veto left all twelve of a day's widget calls stateful.
  {
    family: 'omp',
    purpose: 'other',
    match: /you explain one background shell command to a person glancing at a list of running jobs/i,
  },
  {
    family: 'omp',
    purpose: 'other',
    match: /you design the live status widget of a coding agent['’]s background job/i,
    allowTools: true,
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

  // A helper call is a request whose prompt is one of the known templates, matched
  // block by block (see `promptBlocks`). A request that offers tools is an agent turn
  // unless the template lists itself under `allowTools` — the compaction summarizer
  // and the suggestion/recap calls carry the main session's tool definitions.
  if (clientFamily && clientFamily !== UNKNOWN_CLIENT_FAMILY_ID) {
    const blocks = promptBlocks(request);
    if (blocks.length) {
      const hasTools = (request.tools?.length ?? 0) > 0;
      for (const template of TEMPLATES) {
        if (hasTools && !template.allowTools) continue;
        if (template.family !== clientFamily) continue;
        if (matchTemplate(blocks, template.match) === undefined) continue;
        return { purpose: template.purpose, stateful: false, source: 'template' };
      }
    }
  }

  return { purpose: 'chat', stateful: true, source: 'default' };
}
