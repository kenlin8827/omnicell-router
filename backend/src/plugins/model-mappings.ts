/**
 * The ONE parser and resolver for the global `modelMappings` contract declared
 * in `manifest.ts`: `[!]<clientId>=<target>[@<effort>][#<label>]`.
 *
 * Every client-gateway plugin imports this module so row grammar, the trailing
 * effort ladder, `ocr/` stripping and `*` glob precedence cannot drift between
 * vendors. Statically imported helpers are flattened into each packaged bundle
 * at build time, like `catalog-def.ts`.
 *
 * Glob semantics (applied to the client id the CLIENT sends, never invented on
 * the wire): `*` matches any run of characters, every other character is
 * literal, matching is anchored at both ends and case-sensitive. Exact rows
 * always beat pattern rows; among patterns the one with the longest literal
 * (non-`*`) run wins; ties go to the first row in config order. A bare `*` is
 * the documented catch-all.
 */

import { EFFORT_LADDER, type ReasoningEffort } from '../types/router.js';

/** Namespace a stored mapping target may still carry (`ocr/k3` → `k3`). */
export const OCR_PREFIX = 'ocr/';

/** The thinking-effort ladder a mapping row may pin. */
export const MAPPING_EFFORT_LADDER = EFFORT_LADDER;

export function isMappingEffort(value: string): value is ReasoningEffort {
  return (EFFORT_LADDER as readonly string[]).includes(value);
}

export function stripOcrPrefix(id: string): string {
  return id.startsWith(OCR_PREFIX) ? id.slice(OCR_PREFIX.length) : id;
}

export interface ModelMapping {
  /** The client's own model id (or `*` glob) as sent by the client. */
  clientId: string;
  /** OCR ref served instead (`provider/model`, a virtual tier, or an `ocr/` id). */
  target: string;
  /** Display label override; empty = caller's default caption. */
  label: string;
  /** Thinking level pinned on every request served through this row. */
  effort?: ReasoningEffort;
  /**
   * Compiled matcher when `clientId` carries `*` (set by `parseModelMapping`,
   * never serialized). Absent = the row is exact (`clientId` compares with `===`).
   */
  re?: RegExp;
}

function compileClientGlob(pattern: string): RegExp {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`);
}

function globSpecificity(pattern: string): number {
  return pattern.split('*').join('').length;
}

export interface ModelMappingRow {
  clientId: string;
  target: string;
  label: string;
  effort?: ReasoningEffort;
}

/**
 * Parse one `[!]<clientId>=<target>[@<effort>][#<label>]` row without the
 * `ocr/` target normalization. A leading `!` disables the row without deleting
 * it. Only a trailing `@<ladder>` token is parsed as an effort pin; any other
 * `@` stays part of `target`.
 */
export function parseMappingRow(spec: string): ModelMappingRow | undefined {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.startsWith('!')) return undefined;
  const eq = trimmed.indexOf('=');
  if (eq <= 0) return undefined;
  const clientId = trimmed.slice(0, eq).trim();
  const rest = trimmed.slice(eq + 1);
  const hash = rest.indexOf('#');
  const served = (hash === -1 ? rest : rest.slice(0, hash)).trim();
  const label = hash === -1 ? '' : rest.slice(hash + 1).trim();
  if (!clientId || !served) return undefined;
  let target = served;
  let effort: ReasoningEffort | undefined;
  const at = served.lastIndexOf('@');
  if (at > 0) {
    const token = served.slice(at + 1).trim().toLowerCase();
    if (isMappingEffort(token)) {
      effort = token;
      target = served.slice(0, at).trim();
    }
  }
  if (!target) return undefined;
  return effort ? { clientId, target, label, effort } : { clientId, target, label };
}

/** Parse one row into the gateway mapping shape (target strips `ocr/`). */
export function parseModelMapping(spec: string): ModelMapping | undefined {
  const row = parseMappingRow(spec);
  if (!row) return undefined;
  const target = stripOcrPrefix(row.target);
  if (!target) return undefined;
  const mapping: ModelMapping = row.effort
    ? { clientId: row.clientId, target, label: row.label, effort: row.effort }
    : { clientId: row.clientId, target, label: row.label };
  // Only a pattern row carries a compiled matcher: an exact row keeps its plain
  // shape (no `re` key at all, not even an undefined one).
  if (mapping.clientId.includes('*')) mapping.re = compileClientGlob(mapping.clientId);
  return mapping;
}

export function parseModelMappings(specs: unknown): ModelMapping[] {
  const rows = Array.isArray(specs)
    ? specs
    : typeof specs === 'string'
      ? specs.split(/\r?\n/)
      : [];
  const out: ModelMapping[] = [];
  const seen = new Set<string>();
  for (const spec of rows) {
    if (typeof spec !== 'string') continue;
    const mapping = parseModelMapping(spec);
    if (!mapping || seen.has(mapping.clientId)) continue;
    seen.add(mapping.clientId);
    out.push(mapping);
  }
  return out;
}

/**
 * Resolve the row that serves one client id. Exact rows always win; among
 * pattern rows the one with the LONGEST literal run is the most specific and
 * takes the request, ties go to the first row in config order.
 */
export function mappingFor(
  mappings: readonly ModelMapping[],
  clientId: string | undefined,
): ModelMapping | undefined {
  const id = clientId?.trim();
  if (!id) return undefined;
  let best: ModelMapping | undefined;
  let bestSpecificity = -1;
  for (const mapping of mappings) {
    if (!mapping.re) {
      // Exact row: parseModelMappings keeps at most one row per clientId.
      if (mapping.clientId === id) return mapping;
      continue;
    }
    if (!mapping.re.test(id)) continue;
    const specificity = globSpecificity(mapping.clientId);
    if (specificity > bestSpecificity) {
      best = mapping;
      bestSpecificity = specificity;
    }
  }
  return best;
}

/**
 * Caption for a relabeled client row. An explicit `#label` wins outright;
 * otherwise the caller's original display name is kept before the OCR marker
 * so a wildcard mapping does not collapse distinct native rows into one
 * indistinguishable `OCR · <target>` caption.
 */
export function mappingCaption(mapping: ModelMapping, originalLabel?: string): string {
  if (mapping.label) return mapping.label;
  const ocr = mapping.effort
    ? `OCR · ${mapping.target} · ${mapping.effort}`
    : `OCR · ${mapping.target}`;
  const original = originalLabel?.trim();
  return original ? `${original} · ${ocr}` : ocr;
}
