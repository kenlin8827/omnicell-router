import { describe, it, expect } from 'bun:test';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCommand } from '../../src/utils/run-command.js';

/**
 * On Windows the spawn goes through cmd.exe, and Node builds that command
 * line as ONE outer-quoted string — the file element itself is never quoted.
 * An absolute command path containing a space (`C:\Users\First
 * Last\AppData\Local\Cline\cline-cli.exe` — the DEFAULT install layout) was
 * therefore resolved by cmd.exe as `C:\Users\First`, which exits 9009 and the
 * version probe classified the installed client as `missing`. The runner now
 * quotes the command element the same way it quotes the args.
 */
describe('runCommand command-element quoting', () => {
  const win = process.platform === 'win32';

  it.skipIf(!win)('runs an absolute path containing a space', async () => {
    const src = process.execPath; // the running bun/node binary
    const dir = mkdtempSync(path.join(tmpdir(), 'ocr quote-'));
    try {
      const exe = path.join(dir, 'engine.exe');
      copyFileSync(src, exe);
      const result = await runCommand(exe, ['--version'], 10_000);
      expect(result.ok).toBe(true);
      expect(result.notFound).toBe(false);
      expect(result.stdout.trim().length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
