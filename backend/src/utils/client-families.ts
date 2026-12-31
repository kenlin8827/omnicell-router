/**
 * Client-family classification — the ONE mapping from a client fingerprint (a
 * self-declared hint — `x-ocr-client`, else the vendor IDE identity header a
 * desktop agent still sends when its fetch strips the User-Agent — else the
 * HTTP User-Agent) to a stable client family for the console.
 *
 * Never IDENTITY: both inputs are client-forgeable and are deliberately never
 * session-identity inputs (ADR-0002 resolves session identity zero-header,
 * anchored on the API-key application). The hint exists because a browser
 * webview strips a script-set `User-Agent` on `fetch` — see
 * `CLIENT_HINT_HEADER`. The family id is the machine key the sessions filter
 * and the console query string use; `label` is an English fallback shown when
 * the console has no localized name for the id. Product names (OpenCode,
 * Cursor, …) are proper nouns and are never translated.
 *
 * The family IS a policy HINT in exactly one place: `CLIENT_WORK_KINDS` feeds
 * the routing judge's criteria variant under `routing.auto.workProfile: auto`
 * (ADR-0001 §4a). A forged User-Agent can therefore change which criteria
 * table the judge reads — and, because a learned route entry is scoped to the
 * variant that earned it, which variant's row the experience table may serve
 * (so it can move the served tier of a prompt that already has a row). It
 * never changes the default tier, the adoption floor, `allowedTiers`, a client
 * tier pin, the mode pin, a combo, or a human-edited route entry. That is the
 * whole blast radius, and it is why the hint stays a hint.
 */
export interface ClientFamily {
  /** Stable machine id (`opencode`, `claude-code`, `pi`, …). Never localized. */
  id: string;
  /** English display label / fallback for unknown UAs. */
  label: string;
}

/**
 * Ordered first-match table. ORDER MATTERS: `pi` is ANCHORED and must be
 * tested before the generic `/anthropic/i` entry — a pi User-Agent embeds no
 * vendor name, but an unanchored `/pi/i` would match "Anthropic/…".
 */
const CLIENT_PATTERNS: [RegExp, string, string][] = [
  // The console's own playground page (frontend/src/pages/PlaygroundPage.tsx
  // sends `OmniCellRouter-Playground/<version>`). Before `pi` so the product
  // prefix can never be mistaken for a vendor SDK.
  [/omnicellrouter-playground/i, 'playground', 'Playground'],
  // pi agent — `pi/<version> (<platform>; <runtime>/<ver>; <arch>)` or `pi`.
  [/^pi(\/|\s|$)/i, 'pi', 'pi'],
  // Coding agents / CLIs
  [/opencode/i, 'opencode', 'OpenCode'],
  [/antigravity/i, 'antigravity', 'Antigravity'],
  [/qoder/i, 'qoder', 'Qoder'],
  // WorkBuddy (Tencent) — its Electron UA, axios interceptor UA and brand UA
  // all carry `WorkBuddy/<version>`; `CodeBuddy` is the legacy product spelling
  // the same client still sends (legacy `.codebuddy` config folder).
  [/workbuddy|codebuddy/i, 'workbuddy', 'WorkBuddy'],
  // omp (oh-my-pi) — `omp/<version>`; its adapter ships in this repo. Anchored
  // so an unrelated token ending in "omp" cannot claim the family.
  [/^omp(\/|\s|$)/i, 'omp', 'OMP'],
  [/claude-cli|claude-code/i, 'claude-code', 'Claude Code'],
  [/chatgpt/i, 'chatgpt', 'ChatGPT'],
  [/codex/i, 'codex', 'Codex / ChatGPT'],
  [/cline/i, 'cline', 'Cline'],
  [/roo-?code/i, 'roo-code', 'Roo Code'],
  [/kilo-?code/i, 'kilo-code', 'Kilo Code'],
  // Cursor was renamed Grok Build (2026-11-30); the family id stays `cursor`
  // because it is the machine key historical sessions already carry.
  [/cursor/i, 'cursor', 'Grok Build (Cursor)'],
  [/windsurf/i, 'windsurf', 'Windsurf'],
  // Chat frontends
  [/cherrystudio/i, 'cherry-studio', 'Cherry Studio'],
  [/chatbox/i, 'chatbox', 'ChatBox'],
  [/lobe-?chat|lobehub/i, 'lobechat', 'LobeChat'],
  [/nextchat|chatgpt-?next-?web/i, 'nextchat', 'NextChat'],
  [/open-?webui/i, 'open-webui', 'Open WebUI'],
  [/librechat/i, 'librechat', 'LibreChat'],
  [/dify/i, 'dify', 'Dify'],
  [/fastgpt/i, 'fastgpt', 'FastGPT'],
  // IDE / editor integrations
  [/visual-?studio-?code|vscode/i, 'vscode', 'VS Code'],
  [/jetbrains/i, 'jetbrains', 'JetBrains'],
  // Official SDKs
  [/openai\/node/i, 'openai-node', 'OpenAI SDK (Node)'],
  [/openai\/python/i, 'openai-python', 'OpenAI SDK (Python)'],
  [/anthropic/i, 'anthropic-sdk', 'Anthropic SDK'],
  [/google-?genai|generativelanguage/i, 'google-genai', 'Google GenAI SDK'],
  // HTTP libraries (generic fallbacks for home-grown callers)
  [/python-?httpx/i, 'python-httpx', 'Python httpx'],
  [/python-?requests/i, 'python-requests', 'Python requests'],
  [/python-?urllib/i, 'python-urllib', 'Python urllib'],
  [/aiohttp/i, 'python-aiohttp', 'Python aiohttp'],
  [/okhttp/i, 'okhttp', 'OkHttp'],
  [/go-http-client/i, 'go-http', 'Go HTTP'],
  [/guzzle/i, 'guzzle', 'Guzzle'],
  [/\bdart\//i, 'dart', 'Dart'],
  [/axios/i, 'axios', 'Axios'],
  [/undici/i, 'undici', 'Node fetch (undici)'],
  // API tools
  [/postmanruntime/i, 'postman', 'Postman'],
  [/insomnia/i, 'insomnia', 'Insomnia'],
  [/\bcurl\/|libcurl/i, 'curl', 'curl'],
  [/wget/i, 'wget', 'Wget'],
];

/** Max length of an unrecognized UA token shown as the label. */
const UNKNOWN_LABEL_CAP = 32;

/** Family id for a User-Agent the table does not recognize. */
export const UNKNOWN_CLIENT_FAMILY_ID = 'unknown';

/** Every family id the table can produce — derived, never a second hand-kept list. */
export const CLIENT_FAMILY_IDS: readonly string[] = CLIENT_PATTERNS.map(([, id]) => id);

/**
 * What kind of work a family's traffic usually carries — the HINT that selects
 * which criteria variant the routing judge reads under
 * `routing.auto.workProfile: auto` (ADR-0001 §4a). Not identity, not a tier:
 * see the module doc.
 *
 * Every id in `CLIENT_PATTERNS` appears in EXACTLY ONE of the three lists
 * (`backend/tests/router/work-profile.test.ts` pins the partition), so a new
 * family has to declare its kind instead of silently inheriting one. An
 * unclassified family falls back to request shape (tools → coding criteria,
 * otherwise the neutral ladder).
 */
export const CLIENT_WORK_KINDS = {
  /** Coding agents / CLIs / editor agents — software work is the traffic. */
  coding: [
    'pi',
    'opencode',
    'antigravity',
    'qoder',
    'workbuddy',
    'omp',
    'claude-code',
    'codex',
    'cline',
    'roo-code',
    'kilo-code',
    'cursor',
    'windsurf',
  ],
  /** Chat frontends — general knowledge work is the traffic. */
  general: [
    'chatgpt',
    'cherry-studio',
    'chatbox',
    'lobechat',
    'nextchat',
    'open-webui',
    'librechat',
    'dify',
    'fastgpt',
  ],
  /**
   * Deliberately unclassified: an editor host, an SDK, an HTTP library or an API
   * tool says nothing about the work behind the request (a VS Code extension
   * can be a chat window; an SDK can drive either).
   */
  unknown: [
    'playground',
    'vscode',
    'jetbrains',
    'openai-node',
    'openai-python',
    'anthropic-sdk',
    'google-genai',
    'python-httpx',
    'python-requests',
    'python-urllib',
    'python-aiohttp',
    'okhttp',
    'go-http',
    'guzzle',
    'dart',
    'axios',
    'undici',
    'postman',
    'insomnia',
    'curl',
    'wget',
    UNKNOWN_CLIENT_FAMILY_ID,
  ],
} as const;

/** Which `CLIENT_WORK_KINDS` list a family id belongs to. */
export type ClientWorkKind = keyof typeof CLIENT_WORK_KINDS;

const WORK_KIND_BY_ID: ReadonlyMap<string, ClientWorkKind> = new Map(
  (Object.entries(CLIENT_WORK_KINDS) as [ClientWorkKind, readonly string[]][]).flatMap(
    ([kind, ids]) => ids.map((id) => [id, kind] as const),
  ),
);

/**
 * The work kind of one family id. An id the table does not classify (including
 * `undefined`, i.e. a request that carried no usable fingerprint) is
 * `'unknown'` — the caller decides what an unknown request reads.
 */
export function clientWorkKindOf(id: string | undefined): ClientWorkKind {
  return (id ? WORK_KIND_BY_ID.get(id) : undefined) ?? 'unknown';
}

/**
 * Inbound header a client uses to declare its own identity, e.g.
 * `OmniCellRouter-Playground/<version>`.
 *
 * A browser webview strips a script-set `User-Agent` on `fetch` (the browser
 * sends its own instead — verified empirically), so the UA alone cannot carry
 * a self-declared id from a console page. A custom header survives, and it is
 * PREFERRED over the UA for family classification. Forgeable, exactly like the
 * UA: never an identity input (ADR-0002), and only ever a policy hint — see
 * the module doc and `CLIENT_WORK_KINDS`.
 */
export const CLIENT_HINT_HEADER = 'x-ocr-client';

/**
 * Vendor IDE identity headers a desktop agent sends on its model calls even
 * when its own fetch strips the User-Agent: WorkBuddy's agent CLI deletes
 * `user-agent` from the model request (Node's fetch then sends a generic
 * `node` UA) but always sends `X-IDE-Type` / `X-IDE-Name` (`WorkBuddy`).
 *
 * Read ONLY as a fallback for the self-declared hint: a value the family
 * table does not recognize falls back to the UA exactly like an unrecognized
 * `x-ocr-client`, so a generic value (`CLI`, `VSCode`, a platform token) can
 * never claim a family on its own. Forgeable like the hint — display-only,
 * never an identity (ADR-0002).
 */
export const CLIENT_IDENTITY_HEADERS: readonly string[] = ['x-ide-name', 'x-ide-type'];

/**
 * The identification material ONE request carried: a self-declared hint
 * (`x-ocr-client`, else `CLIENT_IDENTITY_HEADERS`) and/or the raw inbound
 * User-Agent. Either may be absent.
 */
export interface ClientFingerprint {
  /**
   * Self-declared client id: `x-ocr-client`, else the vendor IDE identity
   * header, e.g. `playground/0.8.5`, `WorkBuddy`.
   */
  hint?: string;
  /** Raw inbound `User-Agent` string. */
  userAgent?: string;
}

/**
 * Classify one User-Agent into a client family. Unknown UAs keep their leading
 * whitespace token (capped) as the label so the console never invents a client
 * that isn't there; the full raw UA stays in the chip tooltip.
 */
export function clientFamilyOf(ua: string): ClientFamily {
  for (const [pattern, id, label] of CLIENT_PATTERNS) {
    if (pattern.test(ua)) return { id, label };
  }
  const token = ua.trim().split(/\s+/)[0] ?? '';
  const label = token.length > UNKNOWN_LABEL_CAP ? `${token.slice(0, UNKNOWN_LABEL_CAP)}…` : token || '—';
  return { id: UNKNOWN_CLIENT_FAMILY_ID, label };
}

/**
 * One family as a session reports it: the family plus the raw fingerprints
 * that produced it (write order). The fingerprint list exists only so the
 * console chip can keep showing the exact value in its tooltip — it is never
 * an identity or a filter key (the family id is).
 */
export interface SessionClientFamily extends ClientFamily {
  /** The identifying strings: a self-declared hint or the raw UA, whichever
   *  classified the request (see `clientFamiliesOf`). */
  fingerprints: string[];
}

/**
 * Resolve ONE request's family. A self-declared hint wins when it names a
 * known family; otherwise the UA classifies, and an unrecognized hint is the
 * last resort. Returns the raw string that actually classified so the console
 * tooltip shows the value the family came from.
 */
function familyOfFingerprint(fp: ClientFingerprint): { family: ClientFamily; raw: string } | undefined {
  const hint = fp.hint?.trim();
  const ua = fp.userAgent?.trim();
  if (hint) {
    const declared = clientFamilyOf(hint);
    if (declared.id !== UNKNOWN_CLIENT_FAMILY_ID) return { family: declared, raw: hint };
  }
  if (ua) return { family: clientFamilyOf(ua), raw: ua };
  if (hint) return { family: clientFamilyOf(hint), raw: hint };
  return undefined;
}

/**
 * Resolve ONE request's client family without exposing the raw source string.
 * Used by usage aggregation, which groups by family id and needs the same
 * hint-first classification the session view uses.
 */
export function clientFamilyOfFingerprint(fp: ClientFingerprint): ClientFamily | undefined {
  return familyOfFingerprint(fp)?.family;
}

/**
 * Distinct families across a session's per-request fingerprints, in write
 * order (first element = display anchor). Fingerprints of the same family
 * collapse to one entry that keeps every contributing value.
 */
export function clientFamiliesOf(fingerprints: readonly ClientFingerprint[]): SessionClientFamily[] {
  const byId = new Map<string, SessionClientFamily>();
  for (const fp of fingerprints) {
    const resolved = familyOfFingerprint(fp);
    if (!resolved) continue;
    const existing = byId.get(resolved.family.id);
    if (existing) {
      existing.fingerprints.push(resolved.raw);
      continue;
    }
    byId.set(resolved.family.id, { ...resolved.family, fingerprints: [resolved.raw] });
  }
  return [...byId.values()];
}
