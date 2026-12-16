// Guard for retired vocabulary. A three-letter token (the letters `l`, `e`, `g`)
// was stretched over six unrelated axes (transport, exchange, build step,
// spawned process, egress route, transfer key) and is neither RFC nor domain
// vocabulary; its Chinese mirror (U+817F) is retired with it.
//
// The ban is absolute: this script scans the whole tree and fails on ANY
// occurrence, including comments and markdown. The banned spellings are encoded
// from character fragments below, so the repository itself contains no
// occurrence of the words this check forbids.
//
//   bun --no-env-file scripts/verify-retired-vocabulary.ts
//
// Exit 1 on any occurrence. CI runs this beside typecheck.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const SKIP_DIRS = new Set([
  '.git',
  '.idea',
  '.ocp',
  '.openidea',
  '.plugin-dist',
  '.scratch',
  '.workbuddy',
  // Local scratch/generated artifacts (gitignored; never source).
  '.claude',
  '.claude-flow',
  '.swarm',
  'tmp',
  'shots',
  '.bun-cache',
  'dist',
  'node_modules',
  'target',
]);

const TEXT_EXT = new Set([
  '.cjs',
  '.cmd',
  '.css',
  '.html',
  '.ini',
  '.js',
  '.json',
  '.jsonc',
  '.md',
  '.mdc',
  '.mjs',
  '.nsh',
  '.nsi',
  '.proto',
  '.ps1',
  '.rs',
  '.sh',
  '.svg',
  '.toml',
  '.ts',
  '.tsx',
  '.txt',
  '.xml',
  '.yaml',
  '.yml',
]);

/**
 * Generated files whose content is third-party NAMES, not our vocabulary: a
 * dependency that happens to be named after the banned token must not fail the
 * build, and renaming a registry entry is not something this repository can do.
 */
const SKIP_FILES = new Set(['bun.lock', 'package-lock.json']);

/**
 * Files with no extension. They are shell entry points and a license text, all
 * authored here, so they are scanned like any other source file.
 */
const TEXT_NO_EXT = new Set(['LICENSE', 'ocr', 'omnicell-router']);

/** The banned word, assembled so this file never spells it. */
const WORD = ['l', 'e', 'g'].join('');
const WORD_RE = new RegExp(`${WORD}s?`, 'gi');
/** The banned CJK mirror (U+817F), likewise never written literally. */
const CJK_RE = new RegExp(String.fromCharCode(0x817f));

/** The three spellings a human would actually write: lower, Capitalized, CAPS. */
const SPELLINGS = new Set([WORD, WORD.charAt(0).toUpperCase() + WORD.slice(1), WORD.toUpperCase()]);

/**
 * Whether a line carries the banned word in ANY spelling: bare (any case),
 * plural, and every compound (`EngineXxx`, `assetXxxKey`, `_XXXS`).
 *
 * A plain case-insensitive substring search would trip on words that merely
 * contain the letters, so each hit is judged twice. First by SHAPE: only the
 * three spellings a person would write count, so a chance run of letters inside
 * base64 or a hash (`...FlEGBp...`) is ignored. Then by NEIGHBOURS: a lowercase
 * continuation makes it another English word, and an uppercase continuation of
 * an all-caps token does too. A trailing `S` still counts because it ends the
 * token.
 */
function carriesRetiredWord(text: string): boolean {
  for (const match of text.matchAll(WORD_RE)) {
    const index = match.index ?? 0;
    const word = match[0];
    const bare = word.replace(/s$/i, '');
    if (!SPELLINGS.has(bare)) continue;
    const before = text.slice(index - 1, index);
    const after = text.slice(index + word.length, index + word.length + 1);
    const afterNext = text.slice(index + word.length + 1, index + word.length + 2);
    if (/[a-z]/.test(after)) continue;
    if (bare === WORD && /[A-Za-z]/.test(before)) continue;
    if (bare === WORD.toUpperCase() && /[A-Z]/.test(after) && /[A-Za-z]/.test(afterNext)) continue;
    return true;
  }
  return false;
}

const violations: string[] = [];

function walk(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name));
      continue;
    }
    if (!entry.isFile()) continue;
    const path = join(dir, entry.name);
    const rel = relative(root, path).split('\\').join('/');
    if (SKIP_FILES.has(entry.name)) continue;
    const ext = extname(entry.name);
    const scannable = ext ? TEXT_EXT.has(ext) : TEXT_NO_EXT.has(entry.name);
    if (!scannable) continue;

    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    if (!carriesRetiredWord(text) && !CJK_RE.test(text)) continue;

    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!carriesRetiredWord(line) && !CJK_RE.test(line)) continue;
      violations.push(`${rel}:${i + 1}: ${line.trim()}`);
    }
  }
}

walk(root);

if (violations.length > 0) {
  console.error(`retired vocabulary: ${violations.length} occurrence(s)`);
  for (const line of violations) console.error(`  ${line}`);
  process.exit(1);
}
console.log('retired vocabulary: clean');
