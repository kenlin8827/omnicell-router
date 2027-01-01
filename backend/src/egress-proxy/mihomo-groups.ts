/**
 * Shared proxy-group graph, validation, cycle detection, and pruning (ADR-0022).
 *
 * Single source of truth for `config/index.ts`, `egress-proxy/mihomo-config.ts`,
 * and `routes/console.ts`. Supports Clash/Mihomo DAG nesting (custom groups
 * referencing other custom groups and symbolic `PROXY`, plus `mainGroupGroups`
 * on the main group), whole-subscription `use` with regex `filter` /
 * `exclude-filter`, and `load-balance` groups.
 */
import { DEFAULT_MIHOMO_GROUP, MIHOMO_GROUPS_MAX } from '../config/defaults.js';
import type {
  MihomoGroupType,
  MihomoLoadBalanceStrategy,
  MihomoManualNode,
  MihomoProxyGroupConfig,
  MihomoSubscription,
} from '../config/types.js';
import { cleanSubscriptionNodeName } from './mihomo-subscription-nodes.js';

export const MIHOMO_GROUP_TYPES: readonly MihomoGroupType[] = [
  'select',
  'url-test',
  'fallback',
  'load-balance',
] as const;

export const MIHOMO_LOAD_BALANCE_STRATEGIES: readonly MihomoLoadBalanceStrategy[] = [
  'consistent-hashing',
  'round-robin',
] as const;

export const MIHOMO_GROUP_NAME_RE = /^[^,\u0000-\u001f\u007f\uD800-\uDFFF]{1,64}$/u;

/** Names mihomo (or the symbolic `PROXY` alias) already owns; a custom group
 *  may not shadow one. */
export const MIHOMO_GROUP_RESERVED_NAMES = new Set<string>([
  'PROXY',
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'GLOBAL',
  'COMPATIBLE',
]);

const MIHOMO_GROUP_REGEX_MAX = 256;

export function isAutoGroupType(type: MihomoGroupType): boolean {
  return type !== 'select';
}

/**
 * Automatic groups (`url-test`, `fallback`, `load-balance`) may only nest other
 * automatic groups so they can never indirectly route through `DIRECT`,
 * `REJECT`, or a manual `select` group (which might pick `DIRECT` and win every
 * 0 ms delay test).
 */
export function canReferenceGroup(parentType: MihomoGroupType, childType: MihomoGroupType): boolean {
  return parentType === 'select' || isAutoGroupType(childType);
}

export function sanitizeGroupType(raw: unknown): MihomoGroupType {
  if (raw === 'url-test' || raw === 'fallback' || raw === 'load-balance') return raw;
  return 'select';
}

export function sanitizeLoadBalanceStrategy(raw: unknown): MihomoLoadBalanceStrategy {
  return raw === 'round-robin' ? 'round-robin' : 'consistent-hashing';
}

/**
 * Trimmed Go/mihomo regex string (1..256 chars, no control characters).
 * Intentionally does NOT validate with JS `new RegExp()`: mihomo uses Go RE2
 * and legitimately accepts inline flags such as `(?i)`.
 * A raw backtick is escaped (`\x60`) because mihomo splits a group `filter` /
 * `exclude-filter` on backticks into OR'd regexes; unescaped, an operator regex
 * like ``HK`JP`` would silently mean `HK` OR `JP`.
 */
export function sanitizeGroupRegex(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value || value.length > MIHOMO_GROUP_REGEX_MAX) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
  return value.replace(/`/g, '\\x60');
}

function dedupeStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function sanitizeSubscriptionNodeMap(
  rawPicks: unknown,
  allowedSubscriptionIds: ReadonlySet<string>,
  excludedIds?: ReadonlySet<string>,
): Record<string, string[]> {
  if (!rawPicks || typeof rawPicks !== 'object' || Array.isArray(rawPicks)) return {};
  const entries: Array<[string, string[]]> = [];
  for (const [id, rawNames] of Object.entries(rawPicks)) {
    if (!allowedSubscriptionIds.has(id)) continue;
    if (excludedIds && excludedIds.has(id)) continue;
    const names: string[] = [];
    const seen = new Set<string>();
    for (const item of Array.isArray(rawNames) ? rawNames : []) {
      const nodeName = cleanSubscriptionNodeName(item);
      if (!nodeName || seen.has(nodeName)) continue;
      seen.add(nodeName);
      names.push(nodeName);
    }
    if (names.length > 0) entries.push([id, names]);
  }
  return Object.fromEntries(entries);
}

/**
 * 3-color DFS cycle detector over the main group and custom groups.
 * Returns the cycle display path (e.g. `['PROXY', 'FINAL', 'PROXY']` or
 * `['A', 'B', 'A']`), or `null` if the graph is acyclic.
 */
export function detectMihomoGroupCycle(
  mainGroup: string,
  mainGroupGroups: readonly string[],
  groups: readonly { name: string; proxies?: readonly string[] }[],
): string[] | null {
  const mainKey = mainGroup.toLowerCase();
  const displayName = new Map<string, string>([[mainKey, mainGroup]]);
  const adjacency = new Map<string, string[]>();

  for (const group of groups) {
    const key = group.name.toLowerCase();
    if (!displayName.has(key)) displayName.set(key, group.name);
  }

  const mainEdges: string[] = [];
  const mainSeen = new Set<string>();
  for (const target of mainGroupGroups) {
    if (typeof target !== 'string') continue;
    const key = target.trim().toLowerCase();
    if (!key || !displayName.has(key) || mainSeen.has(key)) continue;
    mainSeen.add(key);
    mainEdges.push(key);
  }
  adjacency.set(mainKey, mainEdges);

  for (const group of groups) {
    const key = group.name.toLowerCase();
    const edges: string[] = [];
    const seen = new Set<string>();
    for (const member of group.proxies ?? []) {
      if (typeof member !== 'string') continue;
      const trimmed = member.trim();
      const upper = trimmed.toUpperCase();
      const targetKey = upper === 'PROXY' ? mainKey : trimmed.toLowerCase();
      if (!displayName.has(targetKey) || seen.has(targetKey)) continue;
      seen.add(targetKey);
      edges.push(targetKey);
    }
    adjacency.set(key, edges);
  }

  // 0 = unvisited, 1 = visiting (on stack), 2 = done
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    color.set(node, 1);
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const state = color.get(next) ?? 0;
      if (state === 1) {
        const start = stack.indexOf(next);
        const cycleKeys = [...stack.slice(start), next];
        return cycleKeys.map((k) => displayName.get(k) ?? k);
      }
      if (state === 0) {
        const found = dfs(next);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(node, 2);
    return null;
  };

  for (const node of displayName.keys()) {
    if ((color.get(node) ?? 0) === 0) {
      const found = dfs(node);
      if (found) return found;
    }
  }
  return null;
}

function canReach(
  adjacency: ReadonlyMap<string, readonly string[]>,
  start: string,
  target: string,
): boolean {
  if (start === target) return true;
  const visited = new Set<string>([start]);
  const queue: string[] = [start];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adjacency.get(cur) ?? []) {
      if (next === target) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

export interface ResolveMihomoGroupGraphInput {
  mainGroup: string;
  mainGroupType: MihomoGroupType;
  rawMainGroupGroups: unknown;
  rawGroups: unknown;
  /** Provider ids eligible to contribute members (all configured subs on load;
   *  enabled subs only on render). */
  allowedSubscriptionIds: ReadonlySet<string>;
  /** All subscription ids reserved against group-name collisions. */
  allSubscriptionIdsForReserved: ReadonlySet<string>;
  manualNames: readonly string[];
  /** `'symbolic'` keeps `'PROXY'` in stored config; `'resolved'` emits `mainGroup`. */
  symbolicProxyMode: 'symbolic' | 'resolved';
}

export interface ResolveMihomoGroupGraphResult {
  groups: MihomoProxyGroupConfig[];
  mainGroupGroups: string[];
}

/** The mihomo proxy-section fields that decide which custom groups render. */
export interface RenderableGroupInput {
  selectedGroup?: string;
  groupType?: MihomoGroupType;
  mainGroupGroups?: readonly string[];
  groups?: readonly MihomoProxyGroupConfig[];
  subscriptions?: readonly MihomoSubscription[];
  manualNodes?: readonly MihomoManualNode[];
}

/** Ids of the subscriptions that contribute providers to a rendered config. */
export function renderableSubscriptionIds(
  subscriptions: readonly MihomoSubscription[] | undefined,
): Set<string> {
  return new Set((subscriptions ?? []).filter((sub) => sub.enabled !== false).map((sub) => sub.id));
}

/**
 * Resolve the custom groups a rendered config actually carries: only ENABLED
 * subscriptions contribute providers, and dead chains are fixpoint-pruned.
 * Single source for the renderer AND the runtime route resolver, so a route
 * target can never authenticate as a group the core never got.
 */
export function resolveRenderableGroups(
  input: RenderableGroupInput,
): { mainGroup: string; groups: MihomoProxyGroupConfig[]; mainGroupGroups: string[] } {
  const mainGroup = input.selectedGroup && input.selectedGroup.trim() ? input.selectedGroup.trim() : DEFAULT_MIHOMO_GROUP;
  const subscriptions = input.subscriptions ?? [];
  const enabled = renderableSubscriptionIds(subscriptions);
  const resolved = resolveMihomoGroupGraph({
    mainGroup,
    mainGroupType: sanitizeGroupType(input.groupType),
    rawMainGroupGroups: input.mainGroupGroups,
    rawGroups: input.groups,
    allowedSubscriptionIds: enabled,
    allSubscriptionIdsForReserved: new Set(subscriptions.map((sub) => sub.id)),
    manualNames: (input.manualNodes ?? []).map((node) => node.name),
    symbolicProxyMode: 'resolved',
  });
  return { mainGroup, groups: resolved.groups, mainGroupGroups: resolved.mainGroupGroups };
}

interface GroupCandidate {
  name: string;
  key: string;
  type: MihomoGroupType;
  strategy?: MihomoLoadBalanceStrategy;
  filter?: string;
  excludeFilter?: string;
  rec: Record<string, unknown>;
}

/**
 * Fail-safe sanitizer and DAG resolver for proxy groups.
 *
 * Guarantees every surviving group is uniquely named, non-empty, acyclic, and
 * free of dangling group references (via incremental DAG edge acceptance
 * followed by fixpoint empty-group pruning).
 */
export function resolveMihomoGroupGraph(input: ResolveMihomoGroupGraphInput): ResolveMihomoGroupGraphResult {
  const {
    mainGroup,
    mainGroupType,
    rawMainGroupGroups,
    rawGroups,
    allowedSubscriptionIds,
    allSubscriptionIdsForReserved,
    manualNames,
    symbolicProxyMode,
  } = input;

  const mainKey = mainGroup.toLowerCase();
  const manualByKey = new Map(manualNames.map((name) => [name.toLowerCase(), name]));
  const reserved = new Set<string>([
    mainKey,
    ...[...MIHOMO_GROUP_RESERVED_NAMES].map((name) => name.toLowerCase()),
    ...[...allSubscriptionIdsForReserved].map((id) => id.toLowerCase()),
    ...manualNames.map((name) => name.toLowerCase()),
  ]);

  // Step 1: Collect unique valid custom group candidates.
  const candidates: GroupCandidate[] = [];
  const candidateByKey = new Map<string, GroupCandidate>();
  if (Array.isArray(rawGroups)) {
    for (const item of rawGroups) {
      if (candidates.length >= MIHOMO_GROUPS_MAX) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      if (!MIHOMO_GROUP_NAME_RE.test(name)) continue;
      const key = name.toLowerCase();
      if (reserved.has(key) || candidateByKey.has(key)) continue;
      const type = sanitizeGroupType(rec.type);
      const strategy = type === 'load-balance' ? sanitizeLoadBalanceStrategy(rec.strategy) : undefined;
      const filter = sanitizeGroupRegex(rec.filter);
      const excludeFilter = sanitizeGroupRegex(rec.excludeFilter);
      const candidate: GroupCandidate = { name, key, type, strategy, filter, excludeFilter, rec };
      candidates.push(candidate);
      candidateByKey.set(key, candidate);
    }
  }

  // Step 2: Resolve members per candidate.
  const resolvedProxiesByKey = new Map<string, string[]>();
  const resolvedUseByKey = new Map<string, string[]>();
  const resolvedSubNodesByKey = new Map<string, Record<string, string[]>>();

  const allowedSubByKey = new Map<string, string>();
  for (const id of allowedSubscriptionIds) allowedSubByKey.set(id.toLowerCase(), id);

  for (const candidate of candidates) {
    const use: string[] = [];
    const useSet = new Set<string>();
    for (const rawId of dedupeStrings(candidate.rec.use)) {
      const canonical = allowedSubByKey.get(rawId.toLowerCase());
      if (!canonical || useSet.has(canonical)) continue;
      useSet.add(canonical);
      use.push(canonical);
    }
    // On the fail-safe boundary, if `use` is non-empty, drop cross-subscription
    // `subscriptionNodes` because mihomo applies a single group `filter` to
    // every provider in `use`.
    const subscriptionNodes = use.length > 0
      ? {}
      : sanitizeSubscriptionNodeMap(candidate.rec.subscriptionNodes, allowedSubscriptionIds, useSet);

    const proxies: string[] = [];
    const seenProxies = new Set<string>();
    for (const item of dedupeStrings(candidate.rec.proxies)) {
      const upper = item.toUpperCase();
      const lower = item.toLowerCase();
      if (candidate.type === 'select' && (upper === 'DIRECT' || upper === 'REJECT')) {
        if (seenProxies.has(upper)) continue;
        seenProxies.add(upper);
        proxies.push(upper);
        continue;
      }
      if (candidate.type === 'select' && (upper === 'PROXY' || lower === mainKey)) {
        const emitted = symbolicProxyMode === 'resolved' ? mainGroup : 'PROXY';
        const dedupeKey = emitted.toLowerCase();
        if (seenProxies.has(dedupeKey) || seenProxies.has(mainKey)) continue;
        seenProxies.add(dedupeKey);
        seenProxies.add(mainKey);
        proxies.push(emitted);
        continue;
      }
      const targetGroup = candidateByKey.get(lower);
      if (targetGroup && targetGroup.key !== candidate.key && canReferenceGroup(candidate.type, targetGroup.type)) {
        if (seenProxies.has(targetGroup.key)) continue;
        seenProxies.add(targetGroup.key);
        proxies.push(targetGroup.name);
        continue;
      }
      const canonicalManual = manualByKey.get(lower);
      if (canonicalManual && !seenProxies.has(canonicalManual.toLowerCase())) {
        seenProxies.add(canonicalManual.toLowerCase());
        proxies.push(canonicalManual);
      }
    }

    resolvedUseByKey.set(candidate.key, use);
    resolvedSubNodesByKey.set(candidate.key, subscriptionNodes);
    resolvedProxiesByKey.set(candidate.key, proxies);
  }

  // Step 3: Filter mainGroupGroups.
  let mainGroupGroups: string[] = [];
  const mainSeen = new Set<string>();
  for (const item of dedupeStrings(rawMainGroupGroups)) {
    const targetGroup = candidateByKey.get(item.toLowerCase());
    if (!targetGroup || mainSeen.has(targetGroup.key)) continue;
    if (!canReferenceGroup(mainGroupType, targetGroup.type)) continue;
    mainSeen.add(targetGroup.key);
    mainGroupGroups.push(targetGroup.name);
  }

  // Step 4: Incremental DAG edge acceptance (cycle breaking).
  const adjacency = new Map<string, string[]>();
  const addEdge = (from: string, to: string): boolean => {
    if (canReach(adjacency, to, from)) return false;
    const list = adjacency.get(from);
    if (list) list.push(to);
    else adjacency.set(from, [to]);
    return true;
  };

  mainGroupGroups = mainGroupGroups.filter((name) => addEdge(mainKey, name.toLowerCase()));

  for (const candidate of candidates) {
    const kept: string[] = [];
    for (const member of resolvedProxiesByKey.get(candidate.key) ?? []) {
      const upper = member.toUpperCase();
      const lower = member.toLowerCase();
      if (upper === 'DIRECT' || upper === 'REJECT') {
        kept.push(member);
        continue;
      }
      if (upper === 'PROXY' || lower === mainKey) {
        if (addEdge(candidate.key, mainKey)) kept.push(member);
        continue;
      }
      if (candidateByKey.has(lower)) {
        if (addEdge(candidate.key, lower)) kept.push(member);
        continue;
      }
      kept.push(member);
    }
    resolvedProxiesByKey.set(candidate.key, kept);
  }

  // Step 5: Fixpoint empty-group pruning.
  let surviving = new Set(candidates.map((c) => c.key));
  let changed = true;
  while (changed) {
    changed = false;
    const dropped = new Set<string>();
    for (const key of surviving) {
      const proxies = resolvedProxiesByKey.get(key) ?? [];
      const use = resolvedUseByKey.get(key) ?? [];
      const subNodes = resolvedSubNodesByKey.get(key) ?? {};
      if (proxies.length === 0 && use.length === 0 && Object.keys(subNodes).length === 0) {
        dropped.add(key);
      }
    }
    if (dropped.size > 0) {
      changed = true;
      surviving = new Set([...surviving].filter((k) => !dropped.has(k)));
      mainGroupGroups = mainGroupGroups.filter((name) => !dropped.has(name.toLowerCase()));
      for (const key of surviving) {
        const proxies = resolvedProxiesByKey.get(key) ?? [];
        const next = proxies.filter((member) => {
          const upper = member.toUpperCase();
          if (upper === 'DIRECT' || upper === 'REJECT' || upper === 'PROXY') return true;
          return !dropped.has(member.toLowerCase());
        });
        resolvedProxiesByKey.set(key, next);
      }
    }
  }

  const groups: MihomoProxyGroupConfig[] = [];
  for (const candidate of candidates) {
    if (!surviving.has(candidate.key)) continue;
    const proxies = resolvedProxiesByKey.get(candidate.key) ?? [];
    const use = resolvedUseByKey.get(candidate.key) ?? [];
    const subscriptionNodes = resolvedSubNodesByKey.get(candidate.key) ?? {};
    const hasSubNodes = Object.keys(subscriptionNodes).length > 0;
    const hasUse = use.length > 0;
    groups.push({
      name: candidate.name,
      type: candidate.type,
      ...(candidate.strategy ? { strategy: candidate.strategy } : {}),
      ...(proxies.length > 0 ? { proxies } : {}),
      ...(hasUse ? { use } : {}),
      ...(hasUse && candidate.filter ? { filter: candidate.filter } : {}),
      ...(hasUse && candidate.excludeFilter ? { excludeFilter: candidate.excludeFilter } : {}),
      ...(hasSubNodes ? { subscriptionNodes } : {}),
    });
  }

  return { groups, mainGroupGroups };
}

export type MihomoGroupValidationCode =
  | 'group-invalid'
  | 'group-mixed-subscription'
  | 'group-empty'
  | 'group-cycle';

export interface MihomoGroupValidationError {
  code: MihomoGroupValidationCode;
  message: string;
  detail?: string;
}

export interface ValidateMihomoGroupsInput {
  mainGroup: string;
  mainGroupType: MihomoGroupType;
  rawMainGroupGroups: unknown;
  rawGroups: unknown;
  subscriptions: readonly MihomoSubscription[];
  manualNodes: readonly MihomoManualNode[];
}

/**
 * Strict save-time validation run on raw incoming groups before `sanitizeProxyConfig`
 * silently drops empty or cyclic entries. Disabled configured subscriptions still
 * count as members on save (consistent with ADR-0022).
 */
export function validateMihomoGroupsBeforeSave(
  input: ValidateMihomoGroupsInput,
): MihomoGroupValidationError | null {
  const {
    mainGroup,
    mainGroupType,
    rawMainGroupGroups,
    rawGroups,
    subscriptions,
    manualNodes,
  } = input;

  const mainKey = mainGroup.toLowerCase();
  const configuredSubIds = new Set(subscriptions.map((sub) => sub.id));
  const reservedSubKeys = new Set(subscriptions.map((sub) => sub.id.toLowerCase()));
  const manualByKey = new Map(manualNodes.map((node) => [node.name.toLowerCase(), node.name]));
  const reserved = new Set<string>([
    mainKey,
    ...[...MIHOMO_GROUP_RESERVED_NAMES].map((name) => name.toLowerCase()),
    ...reservedSubKeys,
    ...manualByKey.keys(),
  ]);

  if (rawGroups !== undefined && !Array.isArray(rawGroups)) {
    return {
      code: 'group-invalid',
      message: 'proxy.mihomo.groups must be an array',
    };
  }

  const groupList = Array.isArray(rawGroups) ? rawGroups : [];
  if (groupList.length > MIHOMO_GROUPS_MAX) {
    return {
      code: 'group-invalid',
      message: `At most ${MIHOMO_GROUPS_MAX} custom proxy groups are allowed`,
    };
  }

  const seenNames = new Set<string>();
  const parsed: Array<{
    name: string;
    key: string;
    type: MihomoGroupType;
    rec: Record<string, unknown>;
  }> = [];

  for (const item of groupList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        code: 'group-invalid',
        message: 'Each proxy group entry must be an object',
      };
    }
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!MIHOMO_GROUP_NAME_RE.test(name)) {
      return {
        code: 'group-invalid',
        message: `Proxy group name "${name}" must match ${MIHOMO_GROUP_NAME_RE.source}`,
        detail: name,
      };
    }
    const key = name.toLowerCase();
    if (reserved.has(key)) {
      return {
        code: 'group-invalid',
        message: `Proxy group name "${name}" collides with a reserved name, node, or subscription`,
        detail: name,
      };
    }
    if (seenNames.has(key)) {
      return {
        code: 'group-invalid',
        message: `Duplicate proxy group name "${name}"`,
        detail: name,
      };
    }
    seenNames.add(key);
    parsed.push({ name, key, type: sanitizeGroupType(rec.type), rec });
  }

  const parsedByKey = new Map(parsed.map((item) => [item.key, item]));

  const configuredSubByKey = new Map<string, string>();
  for (const id of configuredSubIds) configuredSubByKey.set(id.toLowerCase(), id);
  const resolveUseIds = (rawUse: unknown): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rawId of dedupeStrings(rawUse)) {
      const canonical = configuredSubByKey.get(rawId.toLowerCase());
      if (!canonical || seen.has(canonical)) continue;
      seen.add(canonical);
      out.push(canonical);
    }
    return out;
  };

  // Whole-subscription `use` + any `subscriptionNodes` picks: the graph resolver
  // drops picks whenever `use` is non-empty (one group `filter` applies to every
  // provider in `use`), so a save carrying both would silently ignore the picks.
  // Reject the mix instead of accepting a declaration the renderer discards.
  for (const group of parsed) {
    const use = resolveUseIds(group.rec.use);
    if (use.length === 0) continue;
    const rawPicks = group.rec.subscriptionNodes;
    if (rawPicks && typeof rawPicks === 'object' && !Array.isArray(rawPicks)) {
      const pickIds = Object.keys(rawPicks).filter((id) => {
        if (!configuredSubIds.has(id)) return false;
        const list = (rawPicks as Record<string, unknown>)[id];
        return Array.isArray(list) && list.some((entry) => cleanSubscriptionNodeName(entry) !== undefined);
      });
      if (pickIds.length > 0) {
        return {
          code: 'group-mixed-subscription',
          message: `Proxy group "${group.name}" cannot mix whole-subscription use with individual node picks (${pickIds.join(', ')}); nest separate groups instead`,
          detail: group.name,
        };
      }
    }
  }

  // Empty-group check: every configured custom group must have at least one valid member.
  const graphGroupsForCycle: Array<{ name: string; proxies: string[] }> = [];
  for (const group of parsed) {
    const use = resolveUseIds(group.rec.use);
    const useSet = new Set(use);
    const subscriptionNodes = sanitizeSubscriptionNodeMap(group.rec.subscriptionNodes, configuredSubIds, useSet);
    const proxies: string[] = [];
    for (const item of dedupeStrings(group.rec.proxies)) {
      const upper = item.toUpperCase();
      const lower = item.toLowerCase();
      if (group.type === 'select' && (upper === 'DIRECT' || upper === 'REJECT')) {
        proxies.push(upper);
        continue;
      }
      if (group.type === 'select' && (upper === 'PROXY' || lower === mainKey)) {
        proxies.push('PROXY');
        continue;
      }
      const target = parsedByKey.get(lower);
      if (target) {
        if (target.key === group.key) {
          const path = `${group.name} -> ${group.name}`;
          return {
            code: 'group-cycle',
            message: `Proxy group reference cycle detected: ${path}`,
            detail: path,
          };
        }
        if (canReferenceGroup(group.type, target.type)) {
          proxies.push(target.name);
        }
        continue;
      }
      const manual = manualByKey.get(lower);
      if (manual) {
        proxies.push(manual);
      }
    }
    if (proxies.length === 0 && use.length === 0 && Object.keys(subscriptionNodes).length === 0) {
      return {
        code: 'group-empty',
        message: `Proxy group "${group.name}" has no valid members`,
        detail: group.name,
      };
    }
    graphGroupsForCycle.push({ name: group.name, proxies });
  }

  const mainRefs: string[] = [];
  for (const item of dedupeStrings(rawMainGroupGroups)) {
    const target = parsedByKey.get(item.toLowerCase());
    if (!target) continue;
    if (!canReferenceGroup(mainGroupType, target.type)) continue;
    mainRefs.push(target.name);
  }

  const cycle = detectMihomoGroupCycle(mainGroup, mainRefs, graphGroupsForCycle);
  if (cycle) {
    const path = cycle.join(' -> ');
    return {
      code: 'group-cycle',
      message: `Proxy group reference cycle detected: ${path}`,
      detail: path,
    };
  }

  return null;
}
