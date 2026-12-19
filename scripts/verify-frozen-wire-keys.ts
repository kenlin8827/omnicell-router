// Freeze check for behavior-bearing string literals that cross a process or
// package boundary. These are NOT identifier names: the console, an old tab and
// any external automation match on the literal value, so a vocabulary rename
// must never touch them. Run after any rename pass.
//
//   bun --no-env-file scripts/verify-frozen-wire-keys.ts
//
// Exit 1 when a frozen literal is missing. A missing literal means the wire key
// was renamed, which breaks every already-open console and any script that
// matches on the value. That is a silent failure at runtime, which is why this
// check exists.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

interface FrozenLiteral {
  file: string;
  /** Literal that MUST still appear verbatim. */
  needle: string;
  /** What breaks when it disappears, in one line. */
  breaks: string;
  /**
   * The file lives only in a sibling checkout, not in this repository (e.g. a
   * plugin cloned at the tree root and listed in `.gitignore`). A bare clone
   * cannot contain it, so an absent file is skipped; a present one is still
   * checked, so a local clone that renames the literal still fails.
   */
  localOnly?: boolean;
}

const CHECKS: FrozenLiteral[] = [
  // Transfer progress keys: the gateway registers a live transfer under this
  // key and the console cancels it by sending the SAME string back.
  {
    file: 'backend/src/routes/local-models.ts',
    needle: '`model:${',
    breaks: 'model download progress key (console + cancel)',
  },
  {
    file: 'backend/src/routes/local-models.ts',
    needle: '`engine:${',
    breaks: 'engine install progress key (console + cancel)',
  },
  {
    file: 'backend/src/routes/local-models.ts',
    needle: '`asset:${',
    breaks: 'engine asset progress key (console + cancel)',
  },
  {
    file: 'backend/src/routes/mihomo.ts',
    needle: "CORE_TRANSFER = 'core'",
    breaks: 'proxy core install progress key',
  },
  {
    file: 'backend/src/routes/mihomo.ts',
    needle: '`geo:${',
    breaks: 'geo sync progress key',
  },
  {
    file: 'frontend/src/pages/proxy/mihomo/useMihomoPanelController.tsx',
    needle: "'geo:machine'",
    breaks: 'console cancel of a started geo sync',
  },
  {
    file: 'frontend/src/pages/proxy/mihomo/useMihomoPanelController.tsx',
    needle: '`mihomo:geo:${',
    breaks: 'console progress strip key for geo sync',
  },
  {
    file: 'frontend/src/pages/LocalEnginesPage.tsx',
    needle: '`engine:${',
    breaks: 'console install row key',
  },
  {
    file: 'frontend/src/pages/model-market/useMarketCore.tsx',
    needle: '`model:${',
    breaks: 'console download row key',
  },

  // The qoder daemon cache identity must keep the resolved egress value: a
  // child process cannot re-dial, so dropping it would reuse a daemon that
  // still points at the previous proxy.
  {
    file: 'qoder-cli-models/runtime.ts',
    needle: "${proxy ?? 'direct'}",
    breaks: 'daemon cache identity drops the egress (wrong proxy reused)',
    localOnly: true,
  },
];

const failures: string[] = [];
const skipped: string[] = [];

for (const check of CHECKS) {
  let text: string;
  try {
    text = readFileSync(join(root, check.file), 'utf8');
  } catch (err) {
    if (check.localOnly && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      skipped.push(check.file);
      continue;
    }
    failures.push(`${check.file}: unreadable (${err instanceof Error ? err.message : String(err)})`);
    continue;
  }
  if (!text.includes(check.needle)) {
    failures.push(`${check.file}: missing ${JSON.stringify(check.needle)} -> ${check.breaks}`);
  }
}

if (skipped.length > 0) {
  console.log(`frozen wire keys: ${skipped.length} local-only file(s) absent (skipped: ${skipped.join(', ')})`);
}

if (failures.length > 0) {
  console.error(`frozen wire keys: ${failures.length} broken`);
  for (const line of failures) console.error(`  ${line}`);
  process.exit(1);
}

console.log(`frozen wire keys: all ${CHECKS.length - skipped.length} checks pass`);
