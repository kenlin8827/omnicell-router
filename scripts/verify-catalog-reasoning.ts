/**
 * ADR-0035 §3a–3f production gate over a REAL models.dev api.json snapshot.
 *
 * Usage:
 *   bun --no-env-file scripts/verify-catalog-reasoning.ts [path-to-api.json]
 *
 * Without an argument it reads $TEMP/modelsdev-api.json (the operator's own
 * download). Fetches nothing — the test suite and CI stay offline; this is the
 * on-demand / pre-release audit that proves the rules hold over all 7,797 live
 * reasoning rows, not just the fixture matrix in
 * `backend/tests/opencode/catalog-invariants.test.ts`.
 */
import fs from 'node:fs';
import { normalizeModelsDev } from '../backend/src/opencode/catalog/sources/models-dev.js';
import { effortLadderFor } from '../backend/src/providers/boot-direct.js';
import { modelsDevBlock } from '../backend/src/providers/virtual-meta.js';
import { catalogDisableable } from '../backend/src/opencode/catalog/reasoning-declaration.js';
import { EFFORT_LADDER, EFFORT_TO_BUDGET, downgradeReasoning } from '../backend/src/types/router.js';

const file = process.argv[2] ?? `${process.env.TEMP ?? '/tmp'}/modelsdev-api.json`;
if (!fs.existsSync(file)) {
  console.error(`no catalog snapshot at ${file}\n  curl -s https://models.dev/api.json -o "${file}"`);
  process.exit(2);
}

const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const prov = normalizeModelsDev(raw);

let rows = 0;
let fails = 0;
const fail = (id: string, msg: string) => {
  fails++;
  if (fails <= 25) console.log(`  ✗ ${id}: ${msg}`);
};

for (const p of prov) for (const m of p.models) {
  if (m.reasoning !== true) continue;
  rows++;
  const id = `${p.id}/${m.id}`;
  const opts = m.reasoningOptions ?? [];
  const d = m.reasoningDisableable ?? catalogDisableable(m);
  const arr = effortLadderFor(m, true) ?? [];
  const budget = opts.find((o: any) => o.type === 'budget_tokens') as any;
  const hasTable = opts.some((o: any) => o.type === 'effort');
  const hasToggle = opts.some((o: any) => o.type === 'toggle');

  // §3a — an always-on row ([]) advertises no levels.
  if (Array.isArray(opts) && opts.length === 0 && arr.length > 0) fail(id, `always-on advertises [${arr.join(',')}]`);

  // Always-think → no none, and a none-ask lands on a declared rung.
  if (d === false) {
    if (arr.includes('none')) fail(id, 'always-think advertises none');
    const served = downgradeReasoning('none', arr, true);
    if (arr.length > 0 && !arr.includes(served)) fail(id, `none-ask served '${served}' outside the ladder`);
  }

  // §3c — budget window bounds.
  if (budget) {
    if (!hasTable && typeof budget.min === 'number' && budget.min > 0 && !hasToggle && arr.includes('none')) {
      fail(id, `budget-only min=${budget.min} advertised none`);
    }
    if (!hasTable && typeof budget.min === 'number' && budget.min > 0) {
      for (const e of arr) if (e !== 'none' && EFFORT_TO_BUDGET[e] < budget.min) fail(id, `${e} below min ${budget.min}`);
    }
    if (typeof budget.max === 'number') {
      for (const e of arr) if (e !== 'none' && EFFORT_TO_BUDGET[e] > budget.max) fail(id, `${e} above max ${budget.max}`);
    }
  }

  // Ladder shape: real members, strictly ascending.
  for (let i = 0; i < arr.length; i++) {
    if (!EFFORT_LADDER.includes(arr[i] as never)) fail(id, `bogus rung ${arr[i]}`);
    if (i > 0 && EFFORT_LADDER.indexOf(arr[i] as never) <= EFFORT_LADDER.indexOf(arr[i - 1] as never)) {
      fail(id, `not strictly ascending [${arr.join(',')}]`);
    }
  }

  // §3 — the published block never asserts off on an always-think model.
  if (d === false) {
    const bo = (modelsDevBlock(m).reasoning_options ?? []) as any[];
    if (bo.some((o) => o.type === 'toggle' || (o.type === 'effort' && o.values?.includes('none')))) {
      fail(id, 'published block asserts off on an always-think model');
    }
  }
}

console.log(`\nrows audited: ${rows}`);
console.log(`invariant failures: ${fails}`);
console.log(fails === 0 ? '✅ catalogue reasoning invariants hold' : '❌ BROKEN');
process.exit(fails === 0 ? 0 : 1);
