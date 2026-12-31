import type { ClientAdapter } from './base.js';
import type { CoreClientId } from './reserved.js';
import { OpenCodeClientAdapter } from './opencode.js';
import { ClaudeClientAdapter } from './claude.js';
import { CodexClientAdapter } from './codex.js';
import { PiClientAdapter } from './pi.js';
import { HermesClientAdapter } from './hermes.js';
import { DshClientAdapter } from './dsh.js';
import { GrokClientAdapter } from './grok.js';
import { OmpClientAdapter } from './omp.js';
import { KimiClientAdapter } from './kimi.js';
import { ZCodeClientAdapter } from './zcode.js';
import { OpenClawClientAdapter } from './openclaw.js';
import { WorkBuddyClientAdapter } from './workbuddy.js';
import { ClineClientAdapter } from './cline.js';
import { VSCodeClientAdapter } from './vscode.js';
import { BrowserKittenClientAdapter } from './browserkitten.js';
import { KiloCodeClientAdapter } from './kilo-code.js';
import { MimocodeClientAdapter } from './mimocode.js';
import { CrushClientAdapter } from './crush.js';
import { GooseClientAdapter } from './goose.js';
import { FreeCodeClientAdapter } from './free-code.js';
import { ZedClientAdapter } from './zed.js';
import { FactoryClientAdapter } from './factory.js';
import { QwenCodeClientAdapter } from './qwen-code.js';
import { GeminiCliClientAdapter } from './gemini-cli.js';
import { MinimaxCodeClientAdapter } from './minimax-code.js';
import { AntigravityClientAdapter } from './antigravity.js';

/**
 * The hooks this BUILD ships — one instance per client id.
 *
 * The whole ingress-proxy family (Cursor, Qoder, JetBrains) is NOT here: those
 * hooks ship INSIDE their gateway packages (`cursor-gateway`, `qoder-gateway`,
 * `jetbrains-gateway`) as a `client-adapter` part, next to the gateway that
 * answers the hosts they point at. Nothing in this file decides that a client
 * exists — the roster is core hooks plus every installed package
 * (`clients/index.ts`), which is why a new client needs no core release and no
 * edit here.
 *
 * In its own module so the client registry (`index.ts`) can merge it with
 * plugin-contributed adapters without a cycle. The reserved ids live in
 * `reserved.ts` — a LEAF module — so the plugin registry can refuse a
 * shadowing id without importing this map's adapter classes.
 *
 * Typed `Record<CoreClientId, …>`, not `Record<string, …>`: the key list in
 * `reserved.ts` is the single source, so a hook added or removed here without
 * the id list (or the other way round) is a compile error. Package hooks are
 * NOT typed here: they register any string id at runtime (ADR-0027), and core
 * code must never string-reference one. */
export const CORE_ADAPTERS: Record<CoreClientId, ClientAdapter> = {
  opencode: new OpenCodeClientAdapter(),
  claude: new ClaudeClientAdapter(),
  codex: new CodexClientAdapter(),
  pi: new PiClientAdapter(),
  dsh: new DshClientAdapter(),
  hermes: new HermesClientAdapter(),
  omp: new OmpClientAdapter(),
  grok: new GrokClientAdapter(),
  kimi: new KimiClientAdapter(),
  zcode: new ZCodeClientAdapter(),
  openclaw: new OpenClawClientAdapter(),
  workbuddy: new WorkBuddyClientAdapter(),
  cline: new ClineClientAdapter(),
  vscode: new VSCodeClientAdapter(),
  browserkitten: new BrowserKittenClientAdapter(),
  'kilo-code': new KiloCodeClientAdapter(),
  mimocode: new MimocodeClientAdapter(),
  crush: new CrushClientAdapter(),
  goose: new GooseClientAdapter(),
  'free-code': new FreeCodeClientAdapter(),
  zed: new ZedClientAdapter(),
  factory: new FactoryClientAdapter(),
  'qwen-code': new QwenCodeClientAdapter(),
  'gemini-cli': new GeminiCliClientAdapter(),
  'minimax-code': new MinimaxCodeClientAdapter(),
  antigravity: new AntigravityClientAdapter(),
};
