#!/usr/bin/env bun
/**
 * Junie client-side streaming patch — OPT-IN tooling (status / dry-run / apply /
 * revert). Never called by setup: it rewrites vendor bytecode, so the operator
 * asks for it explicitly.
 *
 *   bun scripts/junie-streaming-patch.ts status
 *   bun scripts/junie-streaming-patch.ts dry-run
 *   bun scripts/junie-streaming-patch.ts apply
 *   bun scripts/junie-streaming-patch.ts revert
 *
 * The patch flips ONE byte inside each `junie-release-*.jar`: the `iconst_0`
 * that supplies `computeStreamingEnabled$core`'s "additional" argument becomes
 * `iconst_1`, so a custom model profile streams. The JVM has to reload that
 * class, so QUIT the IDE / any Junie process first — on Windows an open jar is
 * locked and `jar uf` refuses it.
 *
 * The anchor is STRUCTURAL (the `?:` fallback tail), not a frozen byte body:
 * the pre-4171 patch matched all 41 bytes of `isStreamingEnabled()` and that
 * body no longer exists from 4171.7 on. The anchor accepts EITHER gate byte
 * (`iconst_0` or `iconst_1`), so a jar this tool patched stays recognisable to
 * `status` and `revert`. An unknown or non-unique shape is refused, never
 * guessed at.
 *
 * A Junie upgrade replaces the jar entirely, turning the gate back off;
 * re-run `apply` after each upgrade. A revert only undoes a jar this plugin
 * patched (its marker records the patched class's hash).
 *
 * Rewriting a jar needs a full JDK's `jar` tool — a JetBrains Runtime does not
 * ship one. Set `JUNIE_JAR_TOOL` to an absolute path when PATH has none.
 *
 * Full context (why the gate is off, what was measured, per-build results):
 * `plugins/jetbrains-gateway/docs/junie-wire.md`.
 */
import {
  applyJunieStreamingPatch,
  findJunieJars,
  junieStreamingStatus,
  revertJunieStreamingPatch,
} from '../plugins/jetbrains-gateway/junie-streaming.ts';

const action = (process.argv[2] ?? 'status').toLowerCase();

function printJars(jars: string[]): void {
  for (const jar of jars) console.log(`  ${jar}`);
}

if (action === 'status') {
  const jars = findJunieJars();
  if (!jars.length) {
    console.log('No Junie jar found. Set JUNIE_JAR or JUNIE_ACP_ROOT to point at one.');
    process.exit(0);
  }
  const status = junieStreamingStatus(jars);
  for (const entry of status) {
    const label =
      entry.state === 'streaming-on'
        ? 'GATE ON (patched or vendor-enabled)'
        : entry.state === 'streaming-off'
          ? 'GATE OFF (needs the patch)'
          : 'UNKNOWN LAYOUT (refusing to patch)';
    console.log(`${label}  ${entry.jar}${entry.detail ? ` — ${entry.detail}` : ''}`);
  }
  // 0 only when every jar streams; 1 when any does not (so a shell can gate on it).
  process.exit(status.every((s) => s.state === 'streaming-on') ? 0 : 1);
}

if (action === 'dry-run' || action === 'apply' || action === 'revert') {
  const jars = findJunieJars();
  if (!jars.length) {
    console.error('No Junie jar found. Set JUNIE_JAR or JUNIE_ACP_ROOT.');
    process.exit(1);
  }
  const result =
    action === 'revert'
      ? await revertJunieStreamingPatch({ jars })
      : await applyJunieStreamingPatch({ jars, dryRun: action === 'dry-run' });
  for (const outcome of result.jars) {
    console.log(`${outcome.state.toUpperCase().padEnd(11)} ${outcome.jar}${outcome.detail ? ` — ${outcome.detail}` : ''}`);
  }
  if (action === 'dry-run') {
    console.log('\nDry run only — no jar was modified. Quit the IDE/Junie, then run `apply`.');
    process.exit(result.jars.every((o) => o.state !== 'unsupported' && o.state !== 'error') ? 0 : 1);
  }
  if (!result.ok) {
    const toolMissing = result.jars.some((o) => o.state === 'error' && /jar tool/.test(o.detail ?? ''));
    console.error(
      toolMissing
        ? `\nNot all jars are ${action === 'revert' ? 'reverted' : 'patched'}. Rewriting a jar needs a full JDK's 'jar' tool — a JetBrains Runtime ships none. Install a JDK or set JUNIE_JAR_TOOL, then re-run.`
        : `\nNot all jars are ${action === 'revert' ? 'reverted' : 'patched'}. Quit the IDE/Junie (the jar is locked) and re-run.`,
    );
    printJars(jars);
  } else if (action === 'apply') {
    console.log('\nRestart the IDE so Junie reloads the patched class.');
  } else if (result.jars.some((outcome) => outcome.state === 'unpatched')) {
    console.log('\nRestart the IDE so Junie reloads the original class.');
  } else if (result.jars.some((outcome) => outcome.state === 'kept')) {
    console.log('\nNothing to revert — some gate-on jars were not patched by this plugin (or changed since).');
  } else {
    console.log('\nNothing to revert — every jar already has its gate on.');
  }
  process.exit(result.ok ? 0 : 1);
}

console.error(
  `Unknown action: ${action}\nUsage: bun scripts/junie-streaming-patch.ts <status|dry-run|apply|revert>`,
);
process.exit(2);
