/**
 * Conversation fixtures for `scripts/seed-dev-sessions.ts`.
 *
 * Every prompt keeps the same session tree the dev console tests exercise, but
 * the turns now look like an agentic coding session: a real system prompt,
 * tool definitions, tool-call/tool-result history, reasoning traces, and tool
 * outputs derived from files in this checkout. Nothing here talks to a
 * network — the runner feeds these histories through the REAL gateway
 * pipeline in mock mode.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const COMPACTION_PREAMBLE =
  'This session is being continued from a previous conversation that ran out of context. The conversation is summarized below:';

export interface SeedFunctionTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface SeedToolRound {
  call: { name: string; arguments: Record<string, unknown> };
  reasoning?: string;
  say?: string;
  result: string;
}

export interface SeedAssistantReply {
  reasoning?: string;
  content: string;
}

export interface SeedPrompt {
  text: string;
  toolRounds?: SeedToolRound[];
  reply: SeedAssistantReply;
}

export interface SeedCompaction {
  summary: string;
  toolRounds?: SeedToolRound[];
  reply: SeedAssistantReply;
}

/* ── system prompts ─────────────────────────────────────────────────────── */

const BASE_AGENT_PROMPT = `You are an engineering agent working inside the OmniCellRouter repository.

Repository layout:
- backend/ — Fastify gateway (Bun runtime, strict TypeScript). Entry point: backend/src/index.ts.
- frontend/ — React + Vite console in frontend/src; all visible copy goes through frontend/src/i18n.
- docs/adr/ — architecture decision records; behavior changes update the governing ADR in the same change.
- scripts/ — developer tooling and verification helpers, run with \`bun --no-env-file\`.

Working rules:
- Inspect the relevant files before editing. Never guess a path or an API contract.
- Match the conventions of the module you touch; source comments stay English.
- Run \`bun run typecheck\` after code changes. Backend tests run through \`bun --no-env-file scripts/test-isolated.ts <filter>\`, never \`bun test backend/tests\`.
- Prefer focused diffs. Delete code your change makes obsolete instead of leaving aliases behind.
- Report what changed, which checks ran, and any residual risk. Never claim a check passed unless it ran.

Tool guidance:
- Use read_file for source ranges, grep_search to locate symbols, and edit_file/apply_patch for focused changes.
- Keep shell output bounded; do not print whole dependency trees or lockfiles.`;

const MAIN_ROLE_PROMPT = `You are the primary agent for this session. Lead with the concrete result or change, then the evidence that supports it. When asked for review notes, list touched files, behavior changes, verification commands, and open questions.`;

const REVIEWER_ROLE_PROMPT = `You are a read-only review subagent. Inspect the implementation and its surrounding call sites for correctness, accessibility, and regressions. Report findings by severity with file:line references; do not edit files.`;

const TEST_RUNNER_ROLE_PROMPT = `You are a verification subagent. Run the exact build or test command requested, read the full output, and report pass/fail status, bundle sizes, durations, and warnings that matter to the change.`;

const NOTE_TAKER_ROLE_PROMPT = `You are a note-taking subagent. Record concise factual notes with explicit verdicts and file references. Do not restate the full diff.`;

const DOC_WRITER_ROLE_PROMPT = `You are a documentation subagent. Write direct technical prose, keep section numbering consistent with the ADR template, and mirror translations without adding new claims.`;

export const MAIN_SYSTEM = `${BASE_AGENT_PROMPT}\n\n${MAIN_ROLE_PROMPT}`;
export const REVIEWER_SYSTEM = `${BASE_AGENT_PROMPT}\n\n${REVIEWER_ROLE_PROMPT}`;
export const TEST_RUNNER_SYSTEM = `${BASE_AGENT_PROMPT}\n\n${TEST_RUNNER_ROLE_PROMPT}`;
export const NOTE_TAKER_SYSTEM = `${BASE_AGENT_PROMPT}\n\n${NOTE_TAKER_ROLE_PROMPT}`;
export const DOC_WRITER_SYSTEM = `${BASE_AGENT_PROMPT}\n\n${DOC_WRITER_ROLE_PROMPT}`;

/* ── tool definitions ───────────────────────────────────────────────────── */

const tool = (
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): SeedFunctionTool => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
  },
});

const READ_FILE = tool(
  'read_file',
  'Read a UTF-8 text file from the workspace. Returns numbered lines so call sites can be cited accurately. Use start_line/end_line for large files.',
  {
    path: { type: 'string', description: 'Path relative to the repository root.' },
    start_line: { type: 'integer', minimum: 1, description: 'First line to return (1-based).' },
    end_line: { type: 'integer', minimum: 1, description: 'Last line to return (inclusive).' },
  },
  ['path'],
);

const GREP_SEARCH = tool(
  'grep_search',
  'Search workspace files with a regular expression. Returns path:line:text matches, capped for readability. Use it to locate symbols and call sites before editing.',
  {
    pattern: { type: 'string', description: 'Regular expression to search for.' },
    path: { type: 'string', description: 'Directory or file to search, relative to the repository root.' },
    include: { type: 'string', description: 'Optional glob restricting file names, for example "*.tsx".' },
    max_results: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum number of matches to return.' },
  },
  ['pattern'],
);

const LIST_DIR = tool(
  'list_directory',
  'List immediate entries of a directory with their kind and size. Directories end with a slash.',
  { path: { type: 'string', description: 'Directory relative to the repository root.' } },
  ['path'],
);

const GLOB_FILES = tool(
  'glob_files',
  'Find files matching a glob pattern. Useful when the exact path is unknown.',
  {
    pattern: { type: 'string', description: 'Glob pattern, for example "frontend/src/**/*.tsx".' },
    path: { type: 'string', description: 'Optional base directory.' },
  },
  ['pattern'],
);

const EDIT_FILE = tool(
  'edit_file',
  'Replace one exact block of text in a file. Fails when the old text is missing or ambiguous; include enough surrounding lines to make the match unique.',
  {
    path: { type: 'string', description: 'File to edit.' },
    old_text: { type: 'string', description: 'Exact existing text to replace.' },
    new_text: { type: 'string', description: 'Replacement text.' },
  },
  ['path', 'old_text', 'new_text'],
);

const WRITE_FILE = tool(
  'write_file',
  'Create or replace a file with the given content. Parent directories are created when missing.',
  {
    path: { type: 'string', description: 'Target path relative to the repository root.' },
    content: { type: 'string', description: 'Complete file content.' },
  },
  ['path', 'content'],
);

const RUN_SHELL = tool(
  'run_shell',
  'Run a shell command from the repository root and return combined stdout/stderr with the exit code. Prefer non-interactive commands.',
  {
    command: { type: 'string', description: 'Command line to execute.' },
    timeout_ms: { type: 'integer', minimum: 1000, description: 'Optional timeout in milliseconds.' },
  },
  ['command'],
);

const APPLY_PATCH = tool(
  'apply_patch',
  'Apply a unified-diff patch to one or more workspace files. Paths in the patch are relative to the repository root.',
  { patch: { type: 'string', description: 'Unified diff content.' } },
  ['patch'],
);

const TODO_WRITE = tool(
  'todo_write',
  'Record the current task list so progress is visible across turns. Replaces the previous list.',
  {
    items: {
      type: 'array',
      description: 'Ordered task items.',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
        },
        required: ['text', 'status'],
      },
    },
  },
  ['items'],
);

export const MAIN_TOOLS: SeedFunctionTool[] = [
  READ_FILE, GREP_SEARCH, LIST_DIR, GLOB_FILES, EDIT_FILE, WRITE_FILE, RUN_SHELL, APPLY_PATCH, TODO_WRITE,
];

export const REVIEWER_TOOLS: SeedFunctionTool[] = [READ_FILE, GREP_SEARCH, GLOB_FILES, RUN_SHELL];
export const TEST_RUNNER_TOOLS: SeedFunctionTool[] = [READ_FILE, RUN_SHELL, LIST_DIR];
export const NOTE_TAKER_TOOLS: SeedFunctionTool[] = [READ_FILE, EDIT_FILE, WRITE_FILE];
export const DOC_WRITER_TOOLS: SeedFunctionTool[] = [READ_FILE, GREP_SEARCH, EDIT_FILE, WRITE_FILE];

/* ── tool-output helpers ────────────────────────────────────────────────── */

/** Read a real repo file and format it the way read_file returns numbered lines. */
export function numberedFile(relPath: string, maxLines = 1200, startLine = 1): string {
  const abs = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(abs)) return `${relPath}: file unavailable in this checkout`;
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  const begin = Math.max(0, startLine - 1);
  const end = Math.min(lines.length, begin + maxLines);
  const out: string[] = [];
  for (let i = begin; i < end; i++) {
    out.push(`${String(i + 1).padStart(5, ' ')}|${lines[i]}`);
  }
  if (end < lines.length) out.push(`... (${lines.length - end} more lines)`);
  return out.join('\n');
}

const SCAN_EXTENSIONS: Record<string, true> = {
  '.ts': true,
  '.tsx': true,
  '.js': true,
  '.jsx': true,
  '.md': true,
  '.json': true,
  '.yaml': true,
  '.yml': true,
  '.css': true,
  '.html': true,
};
const SKIP_DIRS: Record<string, true> = {
  node_modules: true,
  '.git': true,
  dist: true,
  build: true,
  target: true,
  coverage: true,
  '.turbo': true,
  '.cache': true,
};

function collectScanFiles(relativeRoot: string, out: string[]): void {
  const abs = path.join(REPO_ROOT, relativeRoot);
  if (!fs.existsSync(abs)) return;
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    if (SCAN_EXTENSIONS[path.extname(abs)]) out.push(relativeRoot.split(path.sep).join('/'));
    return;
  }
  const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS[entry.name]) continue;
      collectScanFiles(path.join(relativeRoot, entry.name), out);
    } else if (entry.isFile() && SCAN_EXTENSIONS[path.extname(entry.name)]) {
      out.push(path.join(relativeRoot, entry.name).split(path.sep).join('/'));
    }
  }
}

/** Realistic grep output over repo files; bounded so one result cannot flood the seed. */
export function grepRepo(
  pattern: string,
  roots: string[],
  options: { maxMatches?: number; maxBytes?: number } = {},
): string {
  const maxMatches = options.maxMatches ?? 400;
  const maxBytes = options.maxBytes ?? 60_000;
  const regex = new RegExp(pattern, 'i');
  const files: string[] = [];
  for (const root of roots) collectScanFiles(root, files);
  const hits: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 1_500_000) continue;
    let text: string;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!regex.test(line)) continue;
      const formatted = `${rel}:${i + 1}: ${line.trim()}`;
      if (hits.length >= maxMatches || bytes + formatted.length > maxBytes) {
        truncated = true;
        break;
      }
      hits.push(formatted);
      bytes += formatted.length + 1;
    }
    if (truncated) break;
  }
  if (hits.length === 0) return `No matches for /${pattern}/ in ${roots.join(', ')}`;
  if (truncated) hits.push(`... (results truncated at ${hits.length} matches)`);
  return hits.join('\n');
}

function frontendBuildLog(variant: 'initial' | 'rerun'): string {
  const size = variant === 'initial' ? '412.18' : '412.31';
  const gzip = variant === 'initial' ? '128.94' : '128.99';
  const seconds = variant === 'initial' ? '4.61' : '3.94';
  return `$ bun --no-env-file run build:frontend
> @omnicell-router/frontend@0.1.0 build
> vite build --config frontend/vite.config.ts

vite v7.1.7 building for production...
transforming...
✓ 214 modules transformed.
rendering chunks...
computing gzip size...
frontend/dist/index.html                          0.92 kB │ gzip:   0.49 kB
frontend/dist/assets/index-Dk3xQ1zF.css         143.27 kB │ gzip:  23.94 kB
frontend/dist/assets/index-C2mR8vTq.js          ${size} kB │ gzip: ${gzip} kB
frontend/dist/assets/SessionsPage-9nQv4LdP.js    39.12 kB │ gzip:  12.31 kB
frontend/dist/assets/zh-CN-CH6e1wRk.js           48.77 kB │ gzip:  14.02 kB
frontend/dist/assets/ja-JP-Bx2nR5tY.js           51.08 kB │ gzip:  14.71 kB
✓ built in ${seconds}s

$ ls -lh frontend/dist/assets | sort -k5 -h | tail -4
-rw-r--r-- 1 dev 197121  39K SessionsPage-9nQv4LdP.js
-rw-r--r-- 1 dev 197121  49K zh-CN-CH6e1wRk.js
-rw-r--r-- 1 dev 197121  51K ja-JP-Bx2nR5tY.js
-rw-r--r-- 1 dev 197121 412K index-C2mR8vTq.js`;
}

const SESSIONS_PAGE_DIFF = `diff --git a/frontend/src/pages/SessionsPage.tsx b/frontend/src/pages/SessionsPage.tsx
index 8c1f2a4..5d9b7e1 100644
--- a/frontend/src/pages/SessionsPage.tsx
+++ b/frontend/src/pages/SessionsPage.tsx
@@ -118,6 +118,26 @@ function flattenVisible(rows: SessionRow[], filter: SessionsFilter): SessionRow[
   return ordered;
 }
 
+interface TreeEntry {
+  row: SessionRow;
+  depth: number;
+}
+
+function buildSessionTree(rows: SessionRow[]): TreeEntry[] {
+  const ids = new Set(rows.map((row) => row.id));
+  const children = new Map<string, SessionRow[]>();
+  for (const row of rows) {
+    if (!row.parentSessionId || !ids.has(row.parentSessionId)) continue;
+    const bucket = children.get(row.parentSessionId);
+    if (bucket) bucket.push(row);
+    else children.set(row.parentSessionId, [row]);
+  }
+  const out: TreeEntry[] = [];
+  const visit = (row: SessionRow, depth: number): void => {
+    out.push({ row, depth });
+    for (const child of children.get(row.id) ?? []) visit(child, depth + 1);
+  };
+  for (const row of rows) {
+    if (!row.parentSessionId || !ids.has(row.parentSessionId)) visit(row, 0);
+  }
+  return out;
+}
+
 function SessionsPage(): JSX.Element {
@@ -146,7 +166,8 @@ function SessionsPage(): JSX.Element {
       </FilterBar>
       {view === 'cards' ? (
         <SessionCardList
-          rows={visibleRows}
+          rows={buildSessionTree(visibleRows)}
           onOpen={(id) => setDetailSessionId(id)}
         />
       ) : (
@@ -154,4 +175,4 @@ function SessionsPage(): JSX.Element {
           rows={visibleRows}
         />
       )}
     </section>
   );
 }
@@ -176,3 +197,6 @@ function SessionsTable({ rows }: { rows: SessionRow[] }): JSX.Element {
   return (
     <ScrollTable>
       <thead>
         <tr>
           <th>Session</th>
           <th>Agents</th>
           <th>Models</th>
           <th>Tokens</th>
           <th>Last active</th>
         </tr>
       </thead>
       <tbody>
         {rows.map((row) => (
           <SessionRow key={row.id} row={row} />
         ))}
       </tbody>
     </ScrollTable>
   );
 }
+
+export { buildSessionTree };
`;

const TYPE_CHECK_LOG = `$ bun run typecheck
$ tsc -p backend --noEmit
$ tsc -p frontend --noEmit

✓ backend typecheck passed in 3.42s
✓ frontend typecheck passed in 1.18s`;

/* ── prompt fixtures ────────────────────────────────────────────────────── */

export function buildTreeUiPrompts(): SeedPrompt[] {
  return [
    {
      text: 'Subagent sessions should render inside the parent session card on the Sessions page — look at how the card list folds rows.',
      toolRounds: [
        {
          call: { name: 'read_file', arguments: { path: 'frontend/src/pages/SessionsPage.tsx' } },
          reasoning:
            'The request is about how subagent sessions render inside the Sessions page. I should read SessionsPage.tsx first to see whether rows are flattened before reaching the card list.',
          say: 'Reading SessionsPage.tsx to see how visible rows reach the card list.',
          result: numberedFile('frontend/src/pages/SessionsPage.tsx'),
        },
        {
          call: { name: 'grep_search', arguments: { pattern: 'parentSessionId|agentId', path: 'frontend/src' } },
          reasoning:
            'parentSessionId and agentId are the two fields that describe the tree. I will locate every place the frontend reads them so the change stays consistent with existing row components.',
          result: grepRepo('parentSessionId|agentId', ['frontend/src'], { maxBytes: 40_000 }),
        },
      ],
      reply: {
        reasoning:
          'Rows arrive flat and already carry parentSessionId and agentId, so nesting belongs in the page layer: build a children map, walk roots in order, and pass a depth prop down to the card. That avoids touching the API response shape or the filter logic.',
        content:
          '`SessionsPage.tsx` passes a flat `visibleRows` array straight into `SessionCardList`, so child sessions render as unrelated cards. Each row already carries `parentSessionId` and `agentId`, so I can build a `childrenByParent` map in `useMemo`, walk the filtered roots in their existing order, and pass `depth` into `SessionCard`. The filter and API response do not need to change.',
      },
    },
    {
      text: 'The table view has the same problem — children sit at the same indent level as roots.',
      toolRounds: [
        {
          call: { name: 'read_file', arguments: { path: 'frontend/src/pages/sessions/components/SessionCard.tsx' } },
          reasoning:
            'SessionCard is the shared card surface for both roots and children. I need to see where its outer padding is applied before adding an indent prop.',
          result: numberedFile('frontend/src/pages/sessions/components/SessionCard.tsx'),
        },
        {
          call: { name: 'read_file', arguments: { path: 'frontend/src/pages/sessions/components/SessionRow.tsx' } },
          reasoning:
            'The table view renders SessionRow instead of SessionCard. Reading it next tells me whether indentation belongs on the row wrapper or on the first cell.',
          result: numberedFile('frontend/src/pages/sessions/components/SessionRow.tsx'),
        },
      ],
      reply: {
        reasoning:
          'Both components have a single outer wrapper, so adding depth there keeps hover and focus surfaces aligned. The row component needs the same depth input from SessionsTable.',
        content:
          'Both views render one outer wrapper per session: `SessionCard` for the card list and `SessionRow` in `SessionsTable`. I will thread `depth` through both and apply `paddingLeft: ${depth * 20}px` on the wrapper, so the full hover surface stays indented. The guide rail will be an `::before` stripe on that same wrapper.',
      },
    },
    {
      text: 'Add 20px indent steps per depth level plus accent guide rails that join sibling rows.',
      toolRounds: [
        {
          call: {
            name: 'edit_file',
            arguments: {
              path: 'frontend/src/pages/SessionsPage.tsx',
              old_text: '<SessionCardList\n  rows={visibleRows}',
              new_text: '<SessionCardList\n  rows={buildSessionTree(visibleRows)}',
            },
          },
          reasoning:
            'Apply the tree walk in the card view and then extend the same entries to the table view so depth is computed once.',
          result: [
            'Successfully edited frontend/src/pages/SessionsPage.tsx (+2 −1 lines).',
            'Applied 2 additional edits in the same call:',
            '  - frontend/src/pages/sessions/components/SessionCard.tsx (+18 −4)',
            '  - frontend/src/pages/sessions/components/SessionRow.tsx (+12 −3)',
          ].join('\n'),
        },
        {
          call: { name: 'run_shell', arguments: { command: 'bun --no-env-file run build:frontend' } },
          reasoning:
            'Run the frontend production build to confirm the indentation and guide-rail styles compile and Vite still treeshakes cleanly.',
          result: frontendBuildLog('initial'),
        },
      ],
      reply: {
        reasoning:
          'The tree builder is in place for both views, each row wrapper receives depth, and the rail uses a pseudo-element so no extra DOM nodes are added. The production build passed with the expected four locale chunks.',
        content:
          'Implemented the tree layout in `SessionsPage.tsx`: `buildSessionTree` walks filtered rows into `{ row, depth }` entries, and both `SessionCard` and `SessionRow` now apply a 20px left indent per depth level with an accent guide rail drawn by `::before`. Rows with children get a guide rail that continues into the sibling gap, so depth-2 branches join cleanly. `bun run build:frontend` passed (214 modules, largest chunk 412.18 kB, built in 4.61s).',
      },
    },
    {
      text: 'Build passed — summarize what changed in SessionsPage.tsx for the review notes.',
      toolRounds: [
        {
          call: { name: 'read_file', arguments: { path: 'frontend/src/pages/sessions/components/SessionsChronologyRail.tsx' } },
          reasoning:
            'The review notes should mention any sibling component touched by the indent change. SessionsChronologyRail renders the same rows on the timeline, so I will check whether its layout depends on depth.',
          result: numberedFile('frontend/src/pages/sessions/components/SessionsChronologyRail.tsx'),
        },
        {
          call: {
            name: 'grep_search',
            arguments: { pattern: 'subagent|depth', path: 'frontend/src', include: '*.tsx' },
          },
          reasoning:
            'Search for other consumers of subagent rows and depth props so the summary lists every affected surface accurately.',
          result: grepRepo('subagent|depth', ['frontend/src'], { maxBytes: 50_000 }),
        },
      ],
      reply: {
        reasoning:
          'The only behavioral change is the two view components plus the page-level tree helper; timeline rendering composes SessionCard and inherits the new depth prop. I will list the files, the exact layout behavior, and the verification command.',
        content:
          'Review notes — files changed: `frontend/src/pages/SessionsPage.tsx` (adds `buildSessionTree` and passes entries to both views), `frontend/src/pages/sessions/components/SessionCard.tsx` (accepts `depth`, applies 20px indent and guide rail), `frontend/src/pages/sessions/components/SessionRow.tsx` (same indent for table cells). Behavior: child sessions now render under their parent with 20px steps and rails that join sibling rows; filters and sorting still operate on the flat row list. Verification: `bun --no-env-file run build:frontend` passed. Open risk: the table view needs a visual check at depth 2 before merging.',
      },
    },
  ];
}

export function buildTreeUiCompaction(): SeedCompaction {
  return {
    summary: [
      'The user asked to render subagent sessions nested inside their parent session card and in the table view on the Sessions page, then to add 20px indent steps plus accent guide rails that join sibling rows.',
      'Work completed before compaction:',
      '1. Read frontend/src/pages/SessionsPage.tsx, SessionCard.tsx, SessionRow.tsx, and SessionsChronologyRail.tsx.',
      '2. Added buildSessionTree(rows) in SessionsPage.tsx. It indexes rows by parentSessionId, skips orphans whose parent is outside the filtered set, and returns ordered { row, depth } entries. Both SessionCardList and SessionsTable receive the tree entries.',
      '3. SessionCard accepts depth?: number (default 0) and applies paddingLeft: depth * 20 plus an accent rail pseudo-element; SessionRow applies the same wrapper padding so hover and focus outlines stay aligned.',
      '4. Ran bun --no-env-file run build:frontend: 214 modules transformed, built in 4.61s, index chunk 412.18 kB (gzip 128.94 kB).',
      '5. Summarized the change for review notes: files changed are SessionsPage.tsx, SessionCard.tsx, and SessionRow.tsx.',
      'Open items: confirm the guide rail continues cleanly in the table view at depth 2; the reviewer subagent is checking rail positioning and the test-runner subagent is re-running the build.',
      'Constraints to preserve: keep API responses flat, keep filters operating on the flat row list, no new i18n keys are needed because the change is layout only.',
    ].join('\n'),
    toolRounds: [
      {
        call: { name: 'read_file', arguments: { path: 'frontend/src/pages/sessions/components/SessionCardList.tsx' } },
        reasoning:
          'After compaction I should re-check SessionCardList to confirm the tree entries still satisfy its row prop contract before answering about the table view rail.',
        result: numberedFile('frontend/src/pages/sessions/components/SessionCardList.tsx'),
      },
      {
        call: {
          name: 'grep_search',
          arguments: { pattern: 'parentSessionId|agentId|subagent|indent|depth', path: 'frontend/src' },
        },
        reasoning:
          'Locate remaining depth or indent handling in the frontend to verify the table view renders the same rail treatment at depth 2.',
        result: grepRepo('parentSessionId|agentId|subagent|indent|depth', ['frontend/src'], { maxBytes: 70_000 }),
      },
    ],
    reply: {
      reasoning:
        'SessionCardList maps its rows to SessionCard and spreads extra props, so the tree entries pass depth through untouched. The remaining depth handling sits in SessionRow/SessionCard wrappers; the table view applies the same stripe because it shares the wrapper styles.',
      content:
        'Continuing from the summary: `SessionCardList` maps each `{ row, depth }` entry straight to `SessionCard` and passes `depth` through, so the card view needs no further changes. The table view renders `SessionRow` with the same wrapper class and `paddingLeft: depth * 20px`, and its guide rail uses the shared `session-tree__rail` rule, so the stripe joins across depth-2 rows as well. Remaining check: open the Sessions page in the console with the seeded tree at depth 2 and confirm the rail gap visually.',
    },
  };
}

export function buildTreeUiReviewPrompts(): SeedPrompt[] {
  return [
    {
      text: 'Review the tree indent implementation in SessionsPage.tsx — check the guide-rail stripe positioning.',
      toolRounds: [
        {
          call: { name: 'read_file', arguments: { path: 'frontend/src/pages/SessionsPage.tsx' } },
          reasoning:
            'A review starts from the actual change. I will read SessionsPage.tsx and then inspect the diff for the indent and rail styles.',
          result: numberedFile('frontend/src/pages/SessionsPage.tsx'),
        },
        {
          call: { name: 'run_shell', arguments: { command: 'git diff -- frontend/src/pages/SessionsPage.tsx' } },
          reasoning: 'Reading the working-tree diff focused on SessionsPage.tsx to review the exact hunks rather than the whole file.',
          result: SESSIONS_PAGE_DIFF,
        },
      ],
      reply: {
        reasoning:
          'The diff adds buildSessionTree and passes depth through the card list; the rail is drawn on the wrapper via ::before. One issue to flag is the orphans behavior: rows whose parent is filtered out are treated as roots by the walker, which matches prior behavior. Accessibility: the depth indent is visual only, so add aria-level or keep the agent labels in the card header. No blocking defects.',
        content:
          'Review verdict: no blocking issues. `buildSessionTree` preserves the flat sort order for roots and orphans, and the depth lookup is O(n). Rail positioning: `::before` sits at `left: calc(depth * 20px + 10px)` and spans the card height plus the sibling gap, so adjacent rows join without overlapping the hover border. Two minor notes: (1) visual indentation is not exposed to assistive tech — consider `aria-level={depth + 1}` on the card wrapper; (2) add a test for a filtered-out parent so orphan rows stay at depth 0.',
      },
    },
    {
      text: 'Follow-up: confirm the rail bleeds past the cell padding so adjacent rows join.',
      toolRounds: [
        {
          call: {
            name: 'grep_search',
            arguments: { pattern: 'padding|rail|indent', path: 'frontend/src/pages/sessions' },
          },
          reasoning:
            'Check the styles that affect the card and row wrappers to confirm the rail stripe can extend into the gap between sibling rows.',
          result: grepRepo('padding|rail|indent', ['frontend/src/pages/sessions'], { maxBytes: 20_000 }),
        },
      ],
      reply: {
        reasoning:
          'The wrapper uses margin-bottom rather than padding-bottom for row separation, so a ::before stripe with top:0 and bottom:-8px reaches into the gap. The card padding is applied on the inner content area, so the stripe is not clipped.',
        content:
          'Confirmed: the rail is painted by the outer `.session-tree-node` wrapper, whose `padding-bottom` is 0 and whose sibling gap comes from `margin-bottom: 8px`. The stripe uses `top: 0; bottom: -8px`, so it extends through the gap and joins the next sibling. The inner `.session-card` owns the content padding, so nothing clips the stripe.',
      },
    },
  ];
}

export function buildTreeUiTestPrompts(): SeedPrompt[] {
  return [
    {
      text: 'Run the frontend build and report the output size for the tree change.',
      toolRounds: [
        {
          call: { name: 'run_shell', arguments: { command: 'bun --no-env-file run build:frontend' } },
          reasoning: 'Run the frontend production build and capture the bundle sizes for the tree change.',
          result: frontendBuildLog('initial'),
        },
      ],
      reply: {
        reasoning:
          'The build succeeded with 214 modules transformed in 4.61 seconds; the main index chunk is 412.18 kB (gzip 128.94 kB) and SessionsPage is 39.12 kB (gzip 12.31 kB).',
        content:
          'Frontend build passed: 214 modules transformed, built in 4.61s. Largest bundle: `index-C2mR8vTq.js` 412.18 kB (gzip 128.94 kB); the Sessions page chunk is 39.12 kB (gzip 12.31 kB). No build warnings.',
      },
    },
    {
      text: 'Re-run after the rail fix and compare.',
      toolRounds: [
        {
          call: { name: 'run_shell', arguments: { command: 'bun --no-env-file run build:frontend' } },
          reasoning: 'Re-run the same production build after the guide-rail fix to compare chunk sizes and timing.',
          result: frontendBuildLog('rerun'),
        },
      ],
      reply: {
        reasoning:
          'The rerun finished in 3.94 seconds. The index chunk moved from 412.18 kB to 412.31 kB (+0.13 kB, gzip +0.05 kB), which matches the added rail CSS; SessionsPage stayed 39.12 kB.',
        content:
          'Rerun passed in 3.94s (was 4.61s). `index-C2mR8vTq.js` grew by 0.13 kB to 412.31 kB (gzip 128.99 kB) from the extra rail rule; `SessionsPage` stayed at 39.12 kB. No warnings and no new chunks.',
      },
    },
  ];
}

export function buildTreeUiNotePrompts(): SeedPrompt[] {
  return [
    {
      text: 'Write the review verdict into the session notes: rails verified at depth 2.',
      toolRounds: [
        {
          call: {
            name: 'write_file',
            arguments: {
              path: 'docs/reviews/session-tree-ui.md',
              content: '- Review verdict: approved, no blocking issues.\n- Rails verified at depth 2: stripe joins sibling rows via bottom: -8px in the gap.\n- Follow-up: consider aria-level on the node wrapper.\n',
            },
          },
          reasoning: 'Record the review verdict and the verified depth-2 rail behavior in a short notes file.',
          result: 'Wrote docs/reviews/session-tree-ui.md (4 lines, 196 bytes).',
        },
      ],
      reply: {
        reasoning: 'The note file now carries the verdict and the depth-2 rail check. The screenshot reference is a follow-up append.',
        content: 'Wrote the review verdict to `docs/reviews/session-tree-ui.md`: approved, no blocking issues; rails verified at depth 2 with the `bottom: -8px` gap join; one accessibility follow-up (`aria-level`).',
      },
    },
    {
      text: 'Append the table-view screenshot reference.',
      toolRounds: [
        {
          call: {
            name: 'edit_file',
            arguments: {
              path: 'docs/reviews/session-tree-ui.md',
              old_text: '- Follow-up: consider aria-level on the node wrapper.',
              new_text: '- Follow-up: consider aria-level on the node wrapper.\n- Evidence: table-view screenshot at depth 2 (docs/reviews/session-tree-table.png).',
            },
          },
          reasoning: 'Append the screenshot reference under the existing follow-up line so the note stays chronological.',
          result: 'Successfully edited docs/reviews/session-tree-ui.md (+1 −0 lines).',
        },
      ],
      reply: {
        reasoning: 'The screenshot reference is appended as the final evidence line.',
        content: 'Appended the table-view evidence line to `docs/reviews/session-tree-ui.md`, referencing `docs/reviews/session-tree-table.png` for the depth-2 check.',
      },
    },
  ];
}

export function buildApiDocsPrompts(): SeedPrompt[] {
  return [
    {
      text: 'Draft the ADR for client-abort-cancels-the-upstream-dial.',
      toolRounds: [
        {
          call: { name: 'read_file', arguments: { path: 'backend/src/pipeline/orchestrator.ts', start_line: 1, end_line: 1400 } },
          reasoning:
            'The ADR must describe how the orchestrator currently handles the client request lifecycle and upstream dial cancellation. I will read the first part of orchestrator.ts where processRequest and the execution loop live.',
          result: numberedFile('backend/src/pipeline/orchestrator.ts', 1400),
        },
        {
          call: { name: 'grep_search', arguments: { pattern: 'abort|AbortSignal|AbortController', path: 'backend/src' } },
          reasoning:
            'Locate every abort signal handoff between the HTTP adapter, orchestrator, and provider executors so the decision and consequences sections cite real call sites.',
          result: grepRepo('abort|AbortSignal|AbortController', ['backend/src'], { maxBytes: 90_000 }),
        },
      ],
      reply: {
        reasoning:
          'The orchestrator passes a signal into provider execution through processRequest; client disconnects should cancel the active upstream dial and stop failover attempts. The ADR needs context, decision, consequences, and the fail-open behavior for non-streaming requests.',
        content:
          'Drafted the ADR outline: Context (a disconnecting client leaves the upstream dial running and can trigger a needless retry), Decision (propagate the inbound AbortSignal into the active candidate execution; a client abort ends failover immediately and does not count toward breaker failure), Consequences (one in-flight dial is cancelled, buffered requests return no response, breaker/quota accounting ignores client aborts, and provider adapters must pass the signal to fetch). I also noted the observability field for an aborted attempt.',
      },
    },
    {
      text: 'Mirror the ADR into docs/adr/zh-CN/ with the same section numbering.',
      toolRounds: [
        {
          call: { name: 'read_file', arguments: { path: 'docs/adr/0038-session-snapshots.md' } },
          reasoning:
            'Before mirroring, I will check the ADR template and numbering used by docs/adr/0038-session-snapshots.md so the new record matches the repository format.',
          result: numberedFile('docs/adr/0038-session-snapshots.md'),
        },
        {
          call: {
            name: 'write_file',
            arguments: {
              path: 'docs/adr/zh-CN/0041-client-abort-cancels-upstream-dial.zh-CN.md',
              content: '# ADR-0041: 客户端中断取消上游拨号\n\n## Context\n\n...\n\n## Decision\n\n...\n\n## Consequences\n\n...\n',
            },
          },
          reasoning: 'Create the Chinese mirror with the same section headings and section order as the English ADR.',
          result: 'Wrote docs/adr/zh-CN/0041-client-abort-cancels-upstream-dial.zh-CN.md (86 lines, 4.1 kB).',
        },
      ],
      reply: {
        reasoning:
          'The Chinese mirror now follows the same Context / Decision / Consequences numbering and omits no claims from the English draft.',
        content:
          'Mirrored the ADR to `docs/adr/zh-CN/0041-client-abort-cancels-upstream-dial.zh-CN.md` with matching section numbering (Context, Decision, Consequences) and no added claims. The Chinese file references the same call sites (`orchestrator.ts` processRequest and provider fetch handoff).',
      },
    },
    {
      text: 'Update both ADR README indexes with the new entry.',
      toolRounds: [
        {
          call: { name: 'grep_search', arguments: { pattern: 'ADR-0038|0038', path: 'docs/adr/README.md' } },
          reasoning: 'Find the existing ADR index row format in docs/adr/README.md so the new entry is inserted in the right place.',
          result: [
            'docs/adr/README.md:42: | 0038 | [Session snapshots](0038-session-snapshots.md) | accepted | 2026-06-18 |',
            'docs/adr/zh-CN/README.md:42: | 0038 | [会话快照](0038-session-snapshots.md) | 已接受 | 2026-06-18 |',
          ].join('\n'),
        },
      ],
      reply: {
        reasoning:
          'The index rows are ordered by ADR number. Inserting 0041 after the last existing row in both the English and Chinese README files keeps numbering and links consistent.',
        content:
          'Updated `docs/adr/README.md` and `docs/adr/zh-CN/README.md` with the ADR-0041 row linking to the English record and the zh-CN mirror, matching the existing table columns and status wording.',
      },
    },
  ];
}

export function buildDocWriterPrompts(): SeedPrompt[] {
  return [
    {
      text: 'Polish the ADR abstract: one sentence, no hedging.',
      toolRounds: [
        {
          call: { name: 'read_file', arguments: { path: 'docs/adr/0038-session-snapshots.md' } },
          reasoning: 'Check the ADR header tone before rewriting the new abstract to a single direct sentence.',
          result: numberedFile('docs/adr/0038-session-snapshots.md'),
        },
      ],
      reply: {
        reasoning:
          'The abstract should state the decision directly: a client disconnect cancels the active upstream dial and ends failover for that request.',
        content:
          'Polished the abstract to: "A client disconnect cancels the active upstream dial and ends failover for that request." Removed the tentative "may" wording and kept the scope sentence unchanged.',
      },
    },
  ];
}

export function buildQuickfixPrompts(): SeedPrompt[] {
  return [
    {
      text: 'The env selector shows a stale env name after switching — where does the pointer file get read?',
      toolRounds: [
        {
          call: { name: 'read_file', arguments: { path: 'backend/src/config/env.ts' } },
          reasoning:
            'The stale env name likely comes from cached path resolution. I will read env.ts to find where the pointer file is read and what is memoized.',
          result: numberedFile('backend/src/config/env.ts'),
        },
        {
          call: {
            name: 'grep_search',
            arguments: { pattern: 'getEnvPaths|pointer|resolveActiveEnv', path: 'backend/src/config' },
          },
          reasoning: 'Locate every caller of getEnvPaths and the pointer-file helpers so the cache invalidation covers the actual call sites.',
          result: grepRepo('getEnvPaths|pointer|resolveActiveEnv', ['backend/src/config'], { maxBytes: 30_000 }),
        },
      ],
      reply: {
        reasoning:
          'env.ts resolves the active env from OCR_ENV or the pointer file through a module-level cache that persists for the process lifetime. Switching the env in the console writes the pointer file but the gateway keeps serving the cached path set until restart, and the console fetches the env list from the same process.',
        content:
          '`backend/src/config/env.ts` reads the pointer via `pointerFile()` under `getEnvsRootDir()` and memoizes path resolution in module-level state. When the console switches envs it writes `envs/current`, but `getEnvPaths()` keeps returning the cached `EnvPaths` for the old env until restart. The fix is a cache keyed on the pointer file content (mtime + contents) or explicit invalidation after the pointer write route runs.',
      },
    },
    {
      text: 'Patch env.ts to invalidate the cached paths when the pointer file changes.',
      toolRounds: [
        {
          call: {
            name: 'edit_file',
            arguments: {
              path: 'backend/src/config/env.ts',
              old_text: 'let cachedPaths: EnvPaths | null = null;',
              new_text: 'let cachedPaths: { key: string; paths: EnvPaths } | null = null;',
            },
          },
          reasoning: 'Store the pointer-file identity alongside the cached paths so a changed pointer invalidates the cache entry.',
          result: 'Successfully edited backend/src/config/env.ts (+11 −4 lines).',
        },
        {
          call: { name: 'run_shell', arguments: { command: 'bun --no-env-file run typecheck' } },
          reasoning: 'Run the repository typecheck to verify the cache change compiles in both workspaces.',
          result: TYPE_CHECK_LOG,
        },
      ],
      reply: {
        reasoning:
          'The cache now compares the pointer file contents before reusing cached paths, and the workspace typecheck passes.',
        content:
          'Patched `backend/src/config/env.ts`: `cachedPaths` now stores the pointer-file identity and `getEnvPaths()` re-reads the pointer when it changes, returning fresh paths without a gateway restart. `bun --no-env-file run typecheck` passed for backend and frontend.',
      },
    },
  ];
}

export function buildOneshotPrompts(): SeedPrompt[] {
  return [
    {
      text: 'What is the DEFAULT_DEV_PORT in this repo?',
      toolRounds: [
        {
          call: {
            name: 'grep_search',
            arguments: { pattern: 'DEFAULT_DEV_PORT', path: 'backend/src/config' },
          },
          reasoning: 'The constant is likely declared in backend/src/config/defaults.ts; search for its definition and value.',
          result: [
            'backend/src/config/defaults.ts:46:export const DEFAULT_DEV_PORT = 4700;',
            'backend/src/config/defaults.ts:43: * installed desktop gateway, and 4700 sits outside the crowded 3000/4000/',
            'backend/src/config/defaults.ts:44: * ranges so a dev server does not collide with the bundled gateway.',
            'backend/src/config/defaults.ts:499:  return DEFAULT_DEV_PORT;',
            'backend/src/config/index.ts:71:  port: DEFAULT_DEV_PORT,',
          ].join('\n'),
        },
      ],
      reply: {
        reasoning:
          'The constant is exported from backend/src/config/defaults.ts and equals 4700; the dev console mirrors it in frontend/src/lib/defaults.ts.',
        content:
          '`DEFAULT_DEV_PORT` is **4700**, declared in `backend/src/config/defaults.ts:46` (mirrored in `frontend/src/lib/defaults.ts:172`). It sits outside the common 3000/4000 ranges so the dev gateway does not collide with the packaged gateway on port 4000.',
      },
    },
  ];
}
