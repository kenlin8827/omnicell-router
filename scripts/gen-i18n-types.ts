// Generates frontend/src/i18n/types.ts (the TranslationDict interface) from
// frontend/src/i18n/locales/en-US.ts — the SINGLE SOURCE OF TRUTH for the key
// tree and its per-key documentation. Per-key JSDoc lives next to the English
// text; the generated interface copies key order and comments verbatim, so one
// edit in en-US never needs a matching hand edit in a 6,600-line type file.
//
//   bun --no-env-file scripts/gen-i18n-types.ts            # write types.ts
//   bun --no-env-file scripts/gen-i18n-types.ts --check    # exit 1 when stale
//
// The console i18n verifier (scripts/verify-frontend-i18n.ts) imports
// `checkTypesUpToDate` from here, so a stale types.ts fails the same guard.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = dirname(fileURLToPath(import.meta.url));
const i18nDir = join(here, '..', 'frontend', 'src', 'i18n');
export const EN_US_FILE = join(i18nDir, 'locales', 'en-US.ts');
export const TYPES_FILE = join(i18nDir, 'types.ts');

/** Array-valued fields cannot be derived from the value alone: their element
 *  shape is a named interface in base.ts (they are data the UI edits, not
 *  translatable strings). A new array field must be declared here. */
const ARRAY_FIELD_TYPES: Record<string, string> = {
  playgroundPresets: 'PlaygroundPreset[]',
};

const header = (usedTypes: Set<string>): string =>
  [
    '// AUTO-GENERATED from i18n/locales/en-US.ts — do NOT edit by hand.',
    '// Regenerate with `bun --no-env-file scripts/gen-i18n-types.ts`; the console',
    '// i18n verifier fails when this file is stale. Per-key doc comments live next',
    '// to the English text in en-US.ts and are copied here verbatim.',
    ...(usedTypes.size ? [`import type { ${[...usedTypes].sort().join(', ')} } from './base';`] : []),
    "export type { Lang, PlaygroundPreset, PlaygroundPresetQuestion } from './base';",
    '',
    'export interface TranslationDict {',
  ].join('\n');

interface Leaf {
  key: string;
  comments: string[];
  kind: 'object' | 'array' | 'string';
  children?: Leaf[];
}

/** The JSDoc blocks attached to a member, without the leading indentation of
 *  their first line (emitted with the target member's own indent). */
const jsdocBlocks = (text: string, node: ts.Node): string[] => {
  const trivia = text.slice(node.getFullStart(), node.getStart());
  const blocks: string[] = [];
  for (const m of trivia.matchAll(/\/\*\*[\s\S]*?\*\//g)) blocks.push(m[0].replace(/\s+$/, ''));
  return blocks;
};

/** Keys that are not identifier-safe (e.g. '5h', 'no-registry') keep single
 *  quotes; everything else stays a bare identifier. */
const keyText = (key: string): string =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : `'${key.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const propName = (name: ts.PropertyName): string => {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  throw new Error(`unsupported property name kind ${ts.SyntaxKind[name.kind]} in en-US.ts`);
};

const readEnUS = (text: string): Leaf[] => {
  const sf = ts.createSourceFile(EN_US_FILE, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let root: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'enUS' &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      root = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!root) throw new Error('en-US.ts: export const enUS object literal not found');

  const walk = (obj: ts.ObjectLiteralExpression): Leaf[] =>
    obj.properties.map((prop) => {
      if (!ts.isPropertyAssignment(prop)) {
        throw new Error(`en-US.ts: unsupported member kind ${ts.SyntaxKind[prop.kind]}`);
      }
      const key = propName(prop.name);
      const comments = jsdocBlocks(text, prop);
      const init = prop.initializer;
      if (ts.isObjectLiteralExpression(init)) return { key, comments, kind: 'object', children: walk(init) };
      if (ts.isArrayLiteralExpression(init)) return { key, comments, kind: 'array' };
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
        return { key, comments, kind: 'string' };
      }
      throw new Error(`en-US.ts: ${key} is not a string, object or array literal`);
    });
  return walk(root);
};

const emit = (leaves: Leaf[], depth: number, path: string[], usedTypes: Set<string>): string[] =>
  leaves.flatMap((leaf) => {
    const ind = '  '.repeat(depth);
    const where = [...path, leaf.key].join('.');
    const out: string[] = [];
    for (const comment of leaf.comments) out.push(ind + comment);
    const name = keyText(leaf.key);
    if (leaf.kind === 'string') {
      out.push(`${ind}${name}: string;`);
    } else if (leaf.kind === 'array') {
      const type = ARRAY_FIELD_TYPES[where];
      if (!type) {
        throw new Error(`gen-i18n-types: array field "${where}" needs an entry in ARRAY_FIELD_TYPES`);
      }
      out.push(`${ind}${name}: ${type};`);
      for (const t of type.match(/[A-Z][A-Za-z0-9_]*/g) ?? []) usedTypes.add(t);
    } else {
      out.push(`${ind}${name}: {`);
      out.push(...emit(leaf.children ?? [], depth + 1, [...path, leaf.key], usedTypes));
      out.push(`${ind}};`);
    }
    return out;
  });

/** The full text types.ts must hold, derived from en-US.ts on disk. */
/** The full text types.ts must hold, derived from en-US.ts on disk. CRLF is
 *  normalised first: a Windows autocrlf worktree is not a content difference. */
export const buildTypesText = (enUsText = readFileSync(EN_US_FILE, 'utf8')): string =>
  buildTypesTextFromLf(enUsText.replace(/\r\n/g, '\n'));

const buildTypesTextFromLf = (enUsText: string): string => {
  const usedTypes = new Set<string>();
  const body = emit(readEnUS(enUsText), 1, [], usedTypes);
  return [header(usedTypes), ...body, '}', ''].join('\n');
};

/** Empty array when types.ts matches the generated text; otherwise one line
 *  naming the drift (stale file or unregenerated hand edit). Line endings are
 *  normalised: a CRLF worktree checkout (Windows autocrlf) is not drift. */
export const checkTypesUpToDate = (): string[] => {
  const expected = buildTypesText();
  const actual = readFileSync(TYPES_FILE, 'utf8').replace(/\r\n/g, '\n');
  if (actual === expected) return [];
  const a = actual.split('\n');
  const b = expected.split('\n');
  const firstDiff = a.findIndex((line, i) => line !== b[i]);
  return [
    `i18n/types.ts is stale (first differing line ${firstDiff + 1}: ${JSON.stringify(a[firstDiff] ?? '<eof>')} ` +
      `vs generated ${JSON.stringify(b[firstDiff] ?? '<eof>')}) — run \`bun --no-env-file scripts/gen-i18n-types.ts\``,
  ];
};

if (import.meta.main) {
  if (process.argv.includes('--check')) {
    const stale = checkTypesUpToDate();
    for (const line of stale) console.error(line);
    console.log(stale.length ? 'i18n/types.ts: STALE' : 'i18n/types.ts: up to date');
    process.exit(stale.length ? 1 : 0);
  }
  writeFileSync(TYPES_FILE, buildTypesText(), 'utf8');
  console.log(`wrote ${TYPES_FILE}`);
}
