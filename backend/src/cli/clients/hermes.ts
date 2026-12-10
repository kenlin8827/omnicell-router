import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { parse, parseDocument, Document, YAMLMap } from 'yaml';
import {
  ClientAdapter,
  createBackup,
  describeBackup,
  restoreBackup,
  defaultGatewayPort,
  OCR_WATERMARK,
} from './base.js';
import { ClientHookStatus, ClientModelSlot, VIRTUAL_AUTO_IDS } from '../types.js';
import { renameWithRetry } from '../../utils/atomic-write.js';
import { composeHookModelIds, resolveClientModelMeta, type ClientModelMeta } from './model-meta.js';

/**
 * Hook target: Hermes Agent (NousResearch/hermes-agent). Hermes reads one
 * YAML config — `<hermes home>/config.yaml`. The route lives in the `model`
 * section: `provider` ("custom" = any OpenAI-compatible endpoint), `base_url`,
 * `api_key`, `default` (the model id) — we claim exactly those four keys on
 * the gateway's OpenAI Chat Completions endpoint.
 *
 * The MODEL LIST lives in a named custom provider (hermes' `/model` and
 * `hermes model` picker reads `providers.<name>.models` verbatim): one managed
 * entry, `omnicell-router`, carries the same base_url + key and the curated
 * catalog — main slot first, then the virtual tier block, then the console's
 * extra concrete models, exactly like the other config-hook adapters. The
 * models field is a DICT keyed by model id, because hermes' context-length
 * resolution checks `providers.<key>.models.<id>.context_length` FIRST
 * (`get_custom_provider_context_length`, before any endpoint probe) and
 * models.dev has no entry for a "custom" provider — without the override
 * every OCR route reads as the 128K fallback. Values come from the gateway
 * catalog (`resolveClientModelMeta`; tier aliases aggregate the MIN context
 * of their members, image claims use intersection semantics).
 *
 * Capability surface hermes exposes for custom providers is image input
 * only (`agent.image_input_mode`; models.dev lookup misses provider
 * "custom", so `auto` degrades every turn to the text pipeline). When EVERY
 * published model declares image input we write `native` — the value the
 * catalog already proves — saving any observed previous value for teardown;
 * a mixed catalog or an explicit user value (native/text) is left alone.
 *
 * The DELEGATION row: hermes routes `delegate_task` subagents via a second
 * model knob, `delegation.model` (absent = inherit the main model). The
 * console role table binds it like pi/omp's roles — written ONLY on an
 * explicit pick, never preset-filled: an auto-filled worker model would
 * silently change what every child runs. Children inherit the parent's
 * provider (our custom entry), so an explicit delegation.provider /
 * delegation.base_url in the user's config routes children elsewhere and
 * an explicit pick is skipped with a loud note, never written against a
 * provider that cannot serve it.
 *
 * Everything else in the file (and it is a heavily commented file — the
 * shipped example runs ~2.5k lines) rides through untouched, because every
 * rewrite goes through `parseDocument`, which preserves the user's comments
 * and unknown fields.
 *
 * The agent matrix: hermes' multi-agent feature is N independent homes —
 * `<hermes home>/profiles/<name>/`, each with its own config.yaml. The
 * DEFAULT agent is the root home this file hooks. Named profiles get one
 * slot each (`agent.<name>`); an explicit pick hooks that profile's own
 * config with the pick as its main model, a bare/auto pick leaves the
 * profile's own routing untouched — never preset-filled, a silent reroute
 * would reach any bot or gateway the profile runs.
 *
 * Hermes home resolution mirrors `hermes_constants.py::_platform_default_hermes_home`:
 * `HERMES_HOME` wins, else `%LOCALAPPDATA%\hermes` on Windows (native
 * installs live there, not under `~`), else `~/.hermes`; the optional
 * `HERMES_DATA_DIR_SUFFIX` appends in both cases.
 */
export function hermesHome(): string {
  const override = process.env.HERMES_HOME?.trim();
  if (override) return override;
  const suffix = process.env.HERMES_DATA_DIR_SUFFIX ?? '';
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, `hermes${suffix}`);
  }
  return path.join(os.homedir(), `.hermes${suffix}`);
}

/** Files whose presence marks a directory under `<hermes home>/profiles/` as
 *  an agent home (hermes' own recognition rule — a bare directory left by
 *  logging or cron is not an agent). */
const AGENT_HOME_IDENTITY_FILES = ['config.yaml', '.env', 'SOUL.md', 'profile.yaml', 'auth.json', 'state.db'];

/** Hermes folds non-ASCII profile names into `uXXXX` escape segments for the
 *  on-disk directory (`\u5f00\u53d1\u5458` → `u5f00-u53d1-u5458`). Reversible — decode
 *  strictly; anything that does not match the fold shape stays verbatim. */
function decodeAgentDirName(name: string): string {
  if (!/^u[0-9a-fA-F]{4}(-u[0-9a-fA-F]{4})*$/.test(name)) return name;
  return name.split('-').map(s => String.fromCharCode(parseInt(s.slice(1), 16))).join('');
}

/** Every named agent profile on this machine (`hermes profile list`'s disk
 *  view): one directory under `<hermes home>/profiles/` carrying an identity
 *  file, each with its OWN config.yaml. The agent matrix's units — sorted
 *  for a deterministic slot order. `label` is the display name hermes itself
 *  keeps in profile.yaml (`ui_meta.*.title`): the directory name can be an
 *  ASCII folding of a non-ASCII profile name (`\u6d4b\u8bd5\u554a` →
 *  `u6d4b-u8bd5-u554a`) — identity, not prose. `role` is profile.yaml's
 *  `description` — hermes' own "what this agent is good at" prose, the same
 *  text its kanban orchestrator routes on. */
export function listAgentHomes(): { name: string; configPath: string; label: string; role?: string }[] {
  const root = path.join(hermesHome(), 'profiles');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const homes: { name: string; configPath: string; label: string; role?: string }[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    if (!AGENT_HOME_IDENTITY_FILES.some(f => fs.existsSync(path.join(dir, f)))) continue;
    const meta = readYamlJs(path.join(dir, 'profile.yaml'));
    const uiMeta = meta?.ui_meta as Record<string, Record<string, unknown>> | undefined;
    const titled = Object.values(uiMeta ?? {}).find(
      v => v && typeof v === 'object' && typeof (v as Record<string, unknown>).title === 'string' && (v as Record<string, unknown>).title
    ) as { title: string } | undefined;
    const role = typeof meta?.description === 'string' && meta.description ? meta.description : undefined;
    homes.push({
      name: e.name,
      configPath: path.join(dir, 'config.yaml'),
      label: titled?.title ?? decodeAgentDirName(e.name),
      ...(role ? { role } : {}),
    });
  }
  return homes.sort((a, b) => a.name.localeCompare(b.name));
}

/** The sidecar key holding the pre-hook `model.default`, restored on teardown. */
const PREVIOUS_DEFAULT_KEY = '_ocr_previous_default';

/** The sidecar key holding the pre-hook `agent.image_input_mode` (restored on
 * teardown; absent = the key did not exist and teardown removes ours). */
const PREVIOUS_IMAGE_MODE_KEY = '_ocr_previous_image_input_mode';

/** The sidecar key holding the pre-hook `delegation.model`, restored on
 * teardown (absent = the key did not exist; teardown removes ours). */
const PREVIOUS_DELEGATION_MODEL_KEY = '_ocr_previous_delegation_model';

/** Named custom provider this adapter owns under the top-level `providers:` map. */
const OCR_PROVIDER_KEY = 'omnicell-router';

/** Parse a YAML file into a Document; null when unreadable, invalid, or not a mapping root. Never throws. */
function readYamlDocument(p: string): Document | null {
  if (!fs.existsSync(p)) return null;
  try {
    const doc = parseDocument(fs.readFileSync(p, 'utf8'));
    if (doc.errors.length > 0) return null;
    const root = doc.toJS();
    if (root === null || root === undefined) return doc; // empty file — fresh scaffold
    if (typeof root !== 'object' || Array.isArray(root)) return null;
    return doc;
  } catch {
    return null;
  }
}

/** Plain-JS view for status reads (comments irrelevant there). Null when invalid. */
function readYamlJs(p: string): Record<string, any> | null {
  if (!fs.existsSync(p)) return null;
  try {
    const data = parse(fs.readFileSync(p, 'utf8'));
    if (data === null || data === undefined) return {};
    if (typeof data !== 'object' || Array.isArray(data)) return null;
    return data as Record<string, any>;
  } catch {
    return null;
  }
}

/** Atomic YAML write (same tmp+rename contract as safeWriteJson). */
function writeYamlDocument(p: string, doc: Document): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp.ocr`;
  fs.writeFileSync(tmp, String(doc), 'utf8');
  try {
    renameWithRetry(tmp, p);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

/** True when a `model.base_url` is one OUR setup wrote (loopback gateway). */
const isOurBaseUrl = (v: unknown, port: number): boolean =>
  typeof v === 'string' && v.includes(`127.0.0.1:${port}`);

export class HermesClientAdapter implements ClientAdapter {
  name = 'hermes' as const;
  hookKind = 'config' as const;
  displayName = 'Hermes Agent';
  /** `hermes --version` prints version information (documented CLI command). */
  versionCmd = ['hermes', '--version'];
  /** Releases are tagged on the GitHub repo (`v1.0.0` at the time of writing). */
  updateSource = { kind: 'github', repo: 'NousResearch/hermes-agent' } as const;

  getConfigPath(): string {
    return path.join(hermesHome(), 'config.yaml');
  }

  async getStatus(): Promise<Omit<ClientHookStatus, 'hookKind'>> {
    const configPath = this.getConfigPath();
    const exists = fs.existsSync(configPath);
    const backupExists = fs.existsSync(`${configPath}.bak.ocr`);
    let hooked = false;
    let details = 'Direct provider connection (not routed through OCR)';
    let mainValue: string | undefined;
    let delegationValue: string | undefined;
    let extras: string[] = [];

    if (exists) {
      const data = readYamlJs(configPath);
      if (data) {
        const gwPort = defaultGatewayPort();
        const model = (data.model ?? {}) as Record<string, unknown>;
        const providers = (data.providers ?? {}) as Record<string, unknown>;
        const managed = providers[OCR_PROVIDER_KEY] as Record<string, unknown> | undefined;
        if (data[OCR_WATERMARK] || isOurBaseUrl(model.base_url, gwPort) || isOurBaseUrl(managed?.base_url, gwPort)) {
          hooked = true;
          // Report the route the config actually carries: the hook may have
          // been written under a different gateway port than the current one.
          const observed =
            typeof model.base_url === 'string' && /^https?:\/\//.test(model.base_url)
              ? model.base_url
              : typeof managed?.base_url === 'string' && /^https?:\/\//.test(managed.base_url)
                ? managed.base_url
                : `:${gwPort}/v1`;
          details = `Routed to OmniCellRouter gateway (${observed}, chat_completions)`;
          if (typeof model.default === 'string' && model.default) mainValue = model.default;
          // The delegation echo: the DEFAULT agent's subagent knob. Only read
          // from a routed config (same contract as the agent rows) — a foreign
          // delegation setting is not ours to report or touch.
          const delegation = data.delegation as Record<string, unknown> | undefined;
          if (delegation && typeof delegation === 'object' && typeof delegation.model === 'string' && delegation.model) {
            delegationValue = delegation.model;
          }
          // Extra concrete ids from the managed catalog — the virtual tier
          // entries are the main slot's namespace, never echoed as extras
          // (same contract as the grok adapter).
          const managedModels = managed?.models as unknown;
          const concreteIds = Array.isArray(managedModels)
            ? managedModels.filter((id): id is string => typeof id === 'string')
            : managedModels && typeof managedModels === 'object'
              ? Object.keys(managedModels as Record<string, unknown>)
              : [];
          extras = concreteIds.filter(id => id !== mainValue && !VIRTUAL_AUTO_IDS.has(id));
        }
      } else {
        details = 'Config exists but could not be parsed as YAML — fix it manually, then re-apply';
      }
    }

    // The agent matrix: one slot per named profile (discovered, never
    // guessed). An unhooked profile reports no value — auto leaves its own
    // routing untouched (see the class header).
    const agentSlots: ClientModelSlot[] = listAgentHomes().map(home => {
      const data = readYamlJs(home.configPath);
      const gwPort = defaultGatewayPort();
      const model = (data?.model ?? {}) as Record<string, unknown>;
      const managed = (data?.providers ?? {})[OCR_PROVIDER_KEY] as Record<string, unknown> | undefined;
      const hookedHere =
        data?.[OCR_WATERMARK] === true || isOurBaseUrl(model.base_url, gwPort) || isOurBaseUrl(managed?.base_url, gwPort);
      const own = typeof model.default === 'string' && model.default ? model.default : undefined;
      // Hooked rows carry only the profile's own role prose — the card
      // already states the interception, "routed through OCR" adds nothing.
      const state = hookedHere
        ? undefined
        : `not routed${own ? ` (own model: ${own})` : ''} — picking a model takes it over`;
      return {
        key: `agent.${home.name}`,
        label: home.label,
        value: hookedHere ? own : undefined,
        default: 'auto',
        description: [home.role, state].filter(Boolean).join(' · '),
      };
    });
    const routedAgents = agentSlots.filter(s => s.value !== undefined).length;
    if (routedAgents > 0) details += `; ${routedAgents} agent profile${routedAgents === 1 ? '' : 's'} routed`;

    return {
      name: this.name,
      displayName: this.displayName,
      configPath,
      exists,
      hooked,
      backupExists,
      details,
      // One row per agent (main = the default agent), then the delegation
      // knob right after it — delegation is the DEFAULT agent's subagent
      // surface — then one row per named profile. Written only on an
      // explicit pick (see the class header). Unset = hermes inherits the
      // main model — displayed as the unset sentinel.
      modelSlots: [
        { key: 'main', value: mainValue, default: 'auto' },
        { key: 'delegation', value: delegationValue, default: 'auto' },
        ...agentSlots,
      ],
      extraModels: extras.length > 0 ? extras : undefined,
    };
  }

  async setup(options?: {
    port?: number;
    models?: Record<string, string>;
    apiKey?: string;
    contextWindow?: number;
    extraModels?: string[];
    /** Effective role bindings (manual picks): role → modelRef. */
    agentModels?: Record<string, string>;
  }): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();
    const port = options?.port || defaultGatewayPort();
    const targetUrl = `http://127.0.0.1:${port}/v1`;
    const apiKey = options?.apiKey?.trim();
    if (!apiKey) {
      return { success: false, message: 'Hermes takeover requires a gateway API key (the model.api_key field carries it)' };
    }

    // Explicit role picks (console slot payload `models` / `agentModels`):
    // hermes' role namespace is the single delegation row.
    const explicitRoles: Record<string, string> = {};
    for (const [role, raw] of Object.entries(options?.models || {})) {
      if (role === 'main' || role.startsWith('agent.')) continue;
      const value = typeof raw === 'string' ? raw.trim() : '';
      // The unset sentinel ("auto" = inherit the main model) is not a model
      // id — never let it through as an explicit pick.
      if (!value || value === 'auto') continue;
      // Multi-segment provider paths are legal model refs (openrouter/org/model).
      if (!/^[\w.:-]+(\/[\w.:-]+)*$/.test(value)) continue;
      explicitRoles[role] = value;
    }
    for (const [role, raw] of Object.entries(options?.agentModels || {})) {
      const value = (raw || '').trim();
      if (!value || !/^[\w.:-]+(\/[\w.:-]+)*$/.test(value)) continue;
      explicitRoles[role] = value;
    }

    // Agent-matrix picks (see the class header): `agent.<name>` slot keys,
    // from both the slot payload (`models`) and the role bindings
    // (`agentModels`). Validated BEFORE any write — a half-applied matrix is
    // worse than a refused one (the default config must not move when agent
    // "x" is unknown or its YAML is unreadable).
    const agentPicks: { name: string; pick: string }[] = [];
    for (const [role, raw] of [...Object.entries(options?.models || {}), ...Object.entries(options?.agentModels || {})]) {
      if (!role.startsWith('agent.')) continue;
      const value = (raw || '').trim();
      if (!value || value === 'auto' || !/^[\w.:-]+(\/[\w.:-]+)*$/.test(value)) continue;
      agentPicks.push({ name: role.slice('agent.'.length), pick: value });
    }
    const agentHomes = listAgentHomes();
    for (const p of agentPicks) {
      const home = agentHomes.find(h => h.name === p.name);
      if (!home) {
        return { success: false, message: `Hermes agent profile "${p.name}" not found under ${path.join(hermesHome(), 'profiles')}` };
      }
      if (fs.existsSync(home.configPath) && readYamlDocument(home.configPath) === null) {
        return { success: false, message: `Could not parse YAML at ${home.configPath}; refusing to overwrite` };
      }
    }

    // Never overwrite a config we cannot parse — it may hold hand-edited YAML.
    let doc: Document;
    if (fs.existsSync(configPath)) {
      const parsed = readYamlDocument(configPath);
      if (parsed === null) {
        return { success: false, message: `Could not parse YAML at ${configPath}; refusing to overwrite` };
      }
      doc = parsed;
      createBackup(configPath);
    } else {
      doc = new Document();
    }

    // Shared composition; the custom-mode chip list stays verbatim (its order
    // IS the user's selection — openclaw's contract, mirrored here).
    const { main, virtuals, extras, rawExtras, chipList } = composeHookModelIds(options?.models?.main, options);
    const listed = chipList ? [...new Set(rawExtras)] : [...new Set([main, ...virtuals, ...extras])];
    const ids = listed.includes(main) ? listed : [main, ...listed];
    // The delegation pick must also exist in the managed provider's models
    // dict — hermes resolves delegation.model against the parent provider
    // (ours), whose catalog is exactly this dict.
    const delegationPick = explicitRoles['delegation'];
    if (delegationPick && !ids.includes(delegationPick)) ids.push(delegationPick);
    // Context metadata resolves for EVERY id the writes place — the default
    // agent's list plus every agent-matrix pick (the context_length
    // overrides and the image-input rule read it).
    const meta = await resolveClientModelMeta([...ids, ...agentPicks.map(p => p.pick)]);

    this.writeRoute(doc, { main, targetUrl, apiKey, ids, meta });
    // Delegation row (see the class header): written ONLY on an explicit
    // pick — never preset-filled, an auto-filled worker model would
    // silently change what every delegate_task child runs. Children
    // inherit the parent's provider, so an explicit delegation.provider /
    // delegation.base_url routes children elsewhere and the pick is
    // skipped loudly instead of resolved against a foreign provider.
    let delegationNote = '';
    if (delegationPick) {
      const delegationNode = doc.get('delegation');
      const foreignRoute =
        delegationNode instanceof YAMLMap &&
        (Boolean(delegationNode.get('provider')) || Boolean(delegationNode.get('base_url')));
      if (foreignRoute) {
        delegationNote = '; delegation pick skipped — delegation.provider/base_url routes subagents elsewhere';
      } else {
        if (!doc.get('delegation') || !(doc.get('delegation') instanceof YAMLMap)) {
          doc.set('delegation', doc.createNode({}));
        }
        const previousDelegation = doc.getIn(['delegation', 'model']);
        if (
          typeof previousDelegation === 'string' &&
          previousDelegation &&
          previousDelegation !== delegationPick &&
          !doc.get(PREVIOUS_DELEGATION_MODEL_KEY)
        ) {
          doc.set(PREVIOUS_DELEGATION_MODEL_KEY, previousDelegation);
        }
        doc.setIn(['delegation', 'model'], delegationPick);
        delegationNote = `; delegation model: ${delegationPick}`;
      }
    }
    writeYamlDocument(configPath, doc);

    // The agent matrix: hook each picked profile's own config.yaml with the
    // pick as its main model and the same curated catalog (one namespace —
    // the profile's pickers read the same managed entry).
    const agentNotes: string[] = [];
    for (const p of agentPicks) {
      const home = agentHomes.find(h => h.name === p.name)!;
      const agentDoc = fs.existsSync(home.configPath) ? readYamlDocument(home.configPath)! : new Document();
      if (fs.existsSync(home.configPath)) createBackup(home.configPath);
      const pickIds = [p.pick, ...ids.filter(id => id !== p.pick)];
      this.writeRoute(agentDoc, { main: p.pick, targetUrl, apiKey, ids: pickIds, meta });
      writeYamlDocument(home.configPath, agentDoc);
      agentNotes.push(`${home.label} → ${p.pick}`);
    }

    const backupNote = describeBackup(configPath);
    const agentNote = agentNotes.length > 0 ? `; agent profiles hooked: ${agentNotes.join(', ')}` : '';
    return {
      success: true,
      message: `Hermes configured to route via OCR (${targetUrl}, ${ids.length} model entr${ids.length === 1 ? 'y' : 'ies'}, default: ${main}, key: set).${delegationNote}${agentNote}${backupNote}`,
    };
  }

  /** Write the OCR route into one parsed hermes config: the `model` section,
   *  the managed named provider, the image-mode rule and the watermark.
   *  Delegation stays in setup() — it is the DEFAULT agent's subagent
   *  surface and carries its own previous-value sidecar. Shared by the
   *  default agent and every agent-matrix profile. */
  private writeRoute(
    doc: Document,
    opts: { main: string; targetUrl: string; apiKey: string; ids: string[]; meta: Record<string, ClientModelMeta> }
  ): void {
    const { main, targetUrl, apiKey, ids, meta } = opts;
    // Hand-edited YAML may carry a scalar where a mapping belongs; replace it
    // rather than writing into a primitive.
    if (!doc.get('model') || !(doc.get('model') instanceof YAMLMap)) {
      doc.set('model', doc.createNode({}));
    }
    const previous = doc.getIn(['model', 'default']);
    if (typeof previous === 'string' && previous && !doc.get(PREVIOUS_DEFAULT_KEY)) {
      doc.set(PREVIOUS_DEFAULT_KEY, previous);
    }
    doc.setIn(['model', 'provider'], 'custom');
    doc.setIn(['model', 'base_url'], targetUrl);
    doc.setIn(['model', 'api_key'], apiKey);
    doc.setIn(['model', 'default'], main);
    // The curated model list — hermes' pickers read this named entry
    // verbatim (see the class header). Entries are DICTS carrying the
    // catalog's context override; hermes checks
    // `providers.<key>.models.<id>.context_length` before any probe, and
    // models.dev cannot answer for a "custom" provider.
    if (!doc.get('providers') || !(doc.get('providers') instanceof YAMLMap)) {
      doc.set('providers', doc.createNode({}));
    }
    const modelEntries: Record<string, Record<string, number>> = {};
    for (const id of ids) {
      const ctx = meta[id]?.contextWindow;
      modelEntries[id] = ctx && ctx > 0 ? { context_length: ctx } : {};
    }
    doc.setIn(['providers', OCR_PROVIDER_KEY], {
      name: 'OmniCellRouter',
      base_url: targetUrl,
      api_key: apiKey,
      models: modelEntries,
    });
    // Image capability (see the class header): native attach only when the
    // whole published catalog declares image input — the intersection rule
    // already applies to tier aliases. An explicit user value never moves;
    // the observed auto is recorded so teardown puts it back.
    const allImage =
      ids.length > 0 && ids.every(id => Array.isArray(meta[id]?.input) && meta[id]!.input!.includes('image'));
    const agentNode = doc.get('agent');
    const currentMode = agentNode instanceof YAMLMap ? agentNode.get('image_input_mode') : undefined;
    if (allImage && (currentMode === undefined || currentMode === 'auto')) {
      if (!doc.get('agent') || !(doc.get('agent') instanceof YAMLMap)) {
        doc.set('agent', doc.createNode({}));
      }
      if (currentMode === 'auto' && !doc.get(PREVIOUS_IMAGE_MODE_KEY)) {
        doc.set(PREVIOUS_IMAGE_MODE_KEY, currentMode);
      }
      doc.setIn(['agent', 'image_input_mode'], 'native');
    }
    doc.set(OCR_WATERMARK, true);
  }

  async teardown(): Promise<{ success: boolean; message: string }> {
    const configPath = this.getConfigPath();

    if (!fs.existsSync(configPath)) {
      return { success: false, message: `Configuration file not found at ${configPath}` };
    }

    const restored = restoreBackup(configPath);
    const doc = readYamlDocument(configPath);
    if (doc === null) {
      return { success: false, message: `Could not parse Hermes config at ${configPath}` };
    }

    // Restore-then-strip (same contract as the grok adapter): a backup taken
    // during a REPEAT setup snapshots the already-hooked config, so restore
    // alone would leave the hook in place. The strip is watermark-gated:
    // a RESTORED pre-hook original carries no marker, and `model.base_url`
    // is a shared key — stripping it blind would delete the user's own
    // provider route that the restore just brought back.
    this.strip(doc);
    writeYamlDocument(configPath, doc);

    // The agent matrix reverts too: any profile whose config carries our
    // watermark (or our base_url) gets the same restore-then-strip as the
    // default agent.
    let agentsReverted = 0;
    for (const home of listAgentHomes()) {
      const before = readYamlJs(home.configPath);
      if (!before) continue;
      const model = (before.model ?? {}) as Record<string, unknown>;
      const managed = (before.providers ?? {})[OCR_PROVIDER_KEY] as Record<string, unknown> | undefined;
      const gwPort = defaultGatewayPort();
      if (!before[OCR_WATERMARK] && !isOurBaseUrl(model.base_url, gwPort) && !isOurBaseUrl(managed?.base_url, gwPort)) continue;
      restoreBackup(home.configPath);
      const agentDoc = readYamlDocument(home.configPath);
      if (agentDoc === null) continue;
      this.strip(agentDoc);
      writeYamlDocument(home.configPath, agentDoc);
      agentsReverted++;
    }

    return {
      success: true,
      message:
        (restored
          ? `Hermes configuration restored from backup (${configPath}.bak.ocr)`
          : 'Hermes configuration decoupled from OCR. Reverted to standard configuration.') +
        (agentsReverted > 0 ? `; ${agentsReverted} agent profile${agentsReverted === 1 ? '' : 's'} reverted` : ''),
    };
  }

  /** Remove every OCR-owned key from a parsed config (teardown core). */
  private strip(doc: Document): void {
    const model = doc.get('model');
    if (model instanceof YAMLMap) {
      const ours = doc.get(OCR_WATERMARK) === true || isOurBaseUrl(model.get('base_url'), defaultGatewayPort());
      if (ours) {
        model.delete('provider');
        model.delete('base_url');
        model.delete('api_key');
        const previous = doc.get(PREVIOUS_DEFAULT_KEY);
        if (typeof previous === 'string' && previous) {
          model.set('default', previous);
        } else {
          model.delete('default');
        }
      }
      if (model.items.length === 0) doc.delete('model');
    }
    // The managed named provider: `omnicell-router` is OUR key name inside
    // the user's `providers:` map — removed by that name alone (the map
    // itself is shared, like grok's [model_providers] table); the entry
    // existing is proof it is ours.
    const providers = doc.get('providers');
    if (providers instanceof YAMLMap && providers.get(OCR_PROVIDER_KEY) !== undefined) {
      providers.delete(OCR_PROVIDER_KEY);
      if (providers.items.length === 0) doc.delete('providers');
    }
    // Delegation row: restore-then-strip like the route keys. The gate is
    // the watermark: a RESTORED pre-hook original carries no marker and the
    // user's own delegation section must never be touched by that path,
    // while the hooked config gets its written model taken back — the
    // previous value restored, else the key removed (absent = inherit the
    // main model).
    if (doc.get(OCR_WATERMARK) === true) {
      const delegation = doc.get('delegation');
      if (delegation instanceof YAMLMap) {
        const previousDelegation = doc.get(PREVIOUS_DELEGATION_MODEL_KEY);
        if (typeof previousDelegation === 'string' && previousDelegation) {
          delegation.set('model', previousDelegation);
        } else {
          delegation.delete('model');
        }
        if (delegation.items.length === 0) doc.delete('delegation');
      }
    }
    // Image mode: restore the observed previous value, or remove ours when
    // none existed. Gate the strip the same way the model route is gated —
    // a restored pre-hook original carries no watermark, and a user's own
    // `agent.image_input_mode` must never be touched by that path.
    const prevMode = doc.get(PREVIOUS_IMAGE_MODE_KEY);
    if ((typeof prevMode === 'string' && prevMode) || doc.get(OCR_WATERMARK) === true) {
      const agent = doc.get('agent');
      if (agent instanceof YAMLMap) {
        if (typeof prevMode === 'string' && prevMode) {
          agent.set('image_input_mode', prevMode);
        } else {
          agent.delete('image_input_mode');
        }
        if (agent.items.length === 0) doc.delete('agent');
      }
    }
    // Unconditional: the markers must not survive even if the user hand-deleted
    // the model section between setup and teardown.
    doc.delete(PREVIOUS_DEFAULT_KEY);
    doc.delete(PREVIOUS_IMAGE_MODE_KEY);
    doc.delete(PREVIOUS_DELEGATION_MODEL_KEY);
    doc.delete(OCR_WATERMARK);
  }
}
