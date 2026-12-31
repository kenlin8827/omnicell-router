import type { ProtocolId } from './types.js';

/**
 * Schema dialect layer for the protocol matrix. Canonical IR holds JSON Schema
 * (draft 2020-12); every ingress surface canonicalizes its wire dialect on entry
 * and every egress surface projects the canonical schema into its target dialect.
 * JSON Schema wires (OpenAI Chat, OpenAI Responses, Anthropic Messages) share
 * canonical JSON Schema; Gemini's Schema is the OpenAPI 3.0 subset rendered by
 * ProtoJSON and needs a separate projection at egress.
 */

const JSON_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const SCHEMA_MAP_KEYS = new Set(['properties', '$defs', 'definitions', 'dependentSchemas', 'patternProperties']);
const SCHEMA_NODE_KEYS = new Set([
  'items', 'anyOf', 'oneOf', 'allOf', 'prefixItems', 'not', 'additionalProperties',
  'contains', 'if', 'then', 'else', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems',
]);
const NUMERIC_SCHEMA_KEYS = new Set([
  'maxItems', 'minItems', 'maxLength', 'minLength', 'maxProperties', 'minProperties',
  'maxContains', 'minContains', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf',
]);
const DECIMAL_STRING = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * Writes every dialect difference between a wire schema and canonical JSON
 * Schema: `type` enum names lower-case (`OBJECT` → `object`), int64 constraints
 * that arrive as strings (`"maxItems": "12"`) become numbers, and OpenAPI
 * `nullable` folds into a JSON Schema type union (`type: ['string', 'null']`).
 * Only schema keywords are walked so property names and literal values (`enum`,
 * `const`, `default`) stay byte-identical. Idempotent on canonical schemas.
 */
export function canonicalJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(canonicalJsonSchema);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'type') {
      if (typeof value === 'string') {
        const lower = value.toLowerCase();
        out[key] = JSON_SCHEMA_TYPES.has(lower) ? lower : value;
      } else if (Array.isArray(value)) {
        out[key] = value.map((entry) => {
          if (typeof entry !== 'string') return entry;
          const lower = entry.toLowerCase();
          return JSON_SCHEMA_TYPES.has(lower) ? lower : entry;
        });
      } else {
        out[key] = value;
      }
      continue;
    }
    if (NUMERIC_SCHEMA_KEYS.has(key)) {
      const trimmed = typeof value === 'string' ? value.trim() : '';
      out[key] = trimmed && DECIMAL_STRING.test(trimmed) ? Number(trimmed) : value;
      continue;
    }
    if (SCHEMA_MAP_KEYS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      const mapped: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
        mapped[name] = canonicalJsonSchema(child);
      }
      out[key] = mapped;
      continue;
    }
    out[key] = SCHEMA_NODE_KEYS.has(key) ? canonicalJsonSchema(value) : value;
  }
  if ('nullable' in out) {
    const nullable = out.nullable;
    delete out.nullable;
    if (nullable === true) {
      const type = out.type;
      if (typeof type === 'string') {
        if (type !== 'null') out.type = [type, 'null'];
      } else if (Array.isArray(type)) {
        if (!type.includes('null')) out.type = [...type, 'null'];
      } else if (Array.isArray(out.anyOf)) {
        out.anyOf = [...out.anyOf, { type: 'null' }];
      } else if (Array.isArray(out.oneOf)) {
        out.oneOf = [...out.oneOf, { type: 'null' }];
      }
      // A value restriction still rejects null under the widened type union:
      // `enum` takes an explicit null member, and a `const` becomes the
      // two-member enum (`const` cannot express null alongside its value).
      if (Array.isArray(out.enum) && !out.enum.includes(null)) {
        out.enum = [...out.enum, null];
      }
      if (out.const !== undefined) {
        out.enum = [out.const, null];
        delete out.const;
      }
    }
  }
  return out;
}

const GEMINI_SCHEMA_ALLOWED_KEYS = new Set([
  'type', 'format', 'description', 'nullable', 'enum', 'items', 'properties',
  'required', 'anyOf', 'minItems', 'maxItems', 'minimum', 'maximum', 'minLength',
  'maxLength', 'pattern',
]);

type Wire = Record<string, any>;

function resolveSchemaRef(ref: string, root: Wire): Wire | undefined {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref.slice(2).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = root;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Wire)[part];
  }
  return cur && typeof cur === 'object' && !Array.isArray(cur) ? cur as Wire : undefined;
}

function isNullSchema(node: unknown): boolean {
  return Boolean(node && typeof node === 'object' && !Array.isArray(node) && (node as Wire).type === 'null');
}

/**
 * Project canonical JSON Schema (MCP/OpenAI/Zod/Anthropic) into Gemini's Schema
 * subset: resolves local `#/$defs/*` `$ref`s, folds null union branches into
 * `nullable`, converts `const` to single-value `enum`, and drops unsupported
 * keywords (`$schema`, `additionalProperties`, `default`, `title`, etc.).
 */
function toGeminiSchema(raw: unknown): Wire {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} };
  }
  const root = raw as Wire;
  const visit = (node: unknown, seenRefs: Set<string>): Wire => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return {};
    let source = node as Wire;
    if (typeof source.$ref === 'string') {
      const ref = source.$ref;
      if (!seenRefs.has(ref)) {
        const target = resolveSchemaRef(ref, root);
        if (target) {
          const nextSeen = new Set(seenRefs);
          nextSeen.add(ref);
          const resolved = visit(target, nextSeen);
          const { $ref: _ignored, ...rest } = source;
          if (Object.keys(rest).length === 0) return resolved;
          source = { ...resolved, ...rest };
        }
      }
    }
    const out: Wire = {};
    for (const key of Object.keys(source)) {
      if (!GEMINI_SCHEMA_ALLOWED_KEYS.has(key)) continue;
      out[key] = source[key];
    }
    if (source.const !== undefined && out.enum === undefined) {
      out.enum = [source.const];
    }
    // Gemini carries null admission on `nullable`, never as an enum member:
    // canonical `enum: [..., null]` projects back to `{enum, nullable: true}`.
    if (Array.isArray(out.enum) && out.enum.includes(null)) {
      const values = out.enum.filter((v: unknown) => v !== null);
      out.nullable = true;
      if (values.length > 0) out.enum = values;
      else delete out.enum;
    }
    if (Array.isArray(source.type)) {
      const nonNull = source.type.filter((t): t is string => typeof t === 'string' && t !== 'null');
      if (nonNull.length < source.type.length) out.nullable = true;
      if (nonNull.length === 1) {
        out.type = nonNull[0];
      } else if (nonNull.length > 1) {
        delete out.type;
        out.anyOf = nonNull.map((t) => ({ type: t }));
      } else {
        delete out.type;
      }
    } else if (source.type === 'null') {
      delete out.type;
      out.nullable = true;
    }
    if (Array.isArray(source.oneOf) && out.anyOf === undefined) {
      out.anyOf = source.oneOf;
    }
    if (Array.isArray(out.anyOf)) {
      const nonNullBranches = out.anyOf.filter((b: unknown) => !isNullSchema(b)).map((b: unknown) => visit(b, seenRefs));
      const hadNull = nonNullBranches.length < out.anyOf.length;
      if (hadNull) out.nullable = true;
      if (nonNullBranches.length === 1) {
        const single = nonNullBranches[0]!;
        delete out.anyOf;
        for (const [k, v] of Object.entries(single)) {
          if (out[k] === undefined) out[k] = v;
        }
      } else if (nonNullBranches.length > 1) {
        out.anyOf = nonNullBranches;
      } else {
        delete out.anyOf;
      }
    }
    if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
      const props: Wire = {};
      for (const [k, v] of Object.entries(out.properties as Wire)) {
        props[k] = visit(v, seenRefs);
      }
      out.properties = props;
      if (Array.isArray(out.required)) {
        const filtered = out.required.filter((r: unknown): r is string => typeof r === 'string' && Object.hasOwn(props, r));
        if (filtered.length > 0) out.required = filtered;
        else delete out.required;
      }
    }
    if (out.items !== undefined) {
      if (Array.isArray(out.items)) {
        out.items = out.items.map((item: unknown) => visit(item, seenRefs));
      } else if (out.items && typeof out.items === 'object') {
        out.items = visit(out.items, seenRefs);
      }
    }
    return out;
  };
  return visit(root, new Set());
}

/** Canonical IR schema → the dialect of the target wire. */
export function wireSchemaFor(schema: Record<string, unknown>, protocol: ProtocolId): Record<string, unknown> {
  if (protocol === 'google-gemini') return toGeminiSchema(schema);
  return canonicalJsonSchema(schema) as Record<string, unknown>;
}
