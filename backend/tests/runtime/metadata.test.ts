import { describe, expect, it } from 'bun:test';
import path from 'node:path';
import {
  CLIENT_RUNTIME_ORDER,
  DSH_DESKTOP_CLI_DIRS,
  RUNTIME_METADATA,
  RUNTIME_ORDER,
  clineDesktopCliCandidates,
  probeProgramMarker,
  resolveRuntimeCliCommand,
  runtimeCliPath,
  runtimeInstallState,
  runtimeMetadata,
} from '../../src/runtime/metadata.js';

describe('global runtime metadata', () => {
  it('every row carries a label and universal declares no program', () => {
    for (const [id, meta] of Object.entries(RUNTIME_METADATA)) {
      expect(meta.label.trim().length, id).toBeGreaterThan(0);
    }
    expect(Object.keys(RUNTIME_METADATA.universal.install)).toEqual([]);
    expect(runtimeInstallState('universal')).toEqual({ detected: true, cli: false, desktop: false, ide: false });
  });

  it('detects only real programs — unknown ids, commands, and paths are absent', () => {
    expect(runtimeInstallState('definitely-not-a-runtime')).toEqual({
      detected: false,
      cli: false,
      desktop: false,
      ide: false,
    });
    expect(runtimeMetadata('definitely-not-a-runtime')).toBeUndefined();
    expect(runtimeCliPath('definitely-not-a-runtime')).toBeUndefined();
    expect(probeProgramMarker({ commands: ['definitely-not-a-real-binary-xyz'] })).toBe(false);
    expect(probeProgramMarker({ paths: [path.join('/ocr-no-such-program-xyz')] })).toBe(false);
    expect(resolveRuntimeCliCommand('definitely-not-a-real-binary-xyz')).toBeUndefined();
    expect(resolveRuntimeCliCommand(path.join('/usr', 'bin', 'claude'))).toBeUndefined();
  });

  it('keeps the global table in the declared catalog order with the product-list labels', () => {
    expect(Object.keys(RUNTIME_METADATA)).toEqual([...RUNTIME_ORDER]);
    expect(RUNTIME_ORDER).toHaveLength(29);
    expect('amp' in RUNTIME_METADATA).toBe(false);
    expect('windsurf' in RUNTIME_METADATA).toBe(false);
    expect(RUNTIME_ORDER.slice(0, 23)).toEqual([...CLIENT_RUNTIME_ORDER]);
    expect(CLIENT_RUNTIME_ORDER).toHaveLength(23);
    expect(RUNTIME_ORDER.slice(0, 23)).toEqual([
      'claude',
      'pi',
      'kilo-code',
      'codex',
      'dsh',
      'omp',
      'zcode',
      'cursor',
      'zed',
      'goose',
      'free-code',
      'grok',
      'crush',
      'factory',
      'roo-code',
      'mimocode',
      'qwen-code',
      'opencode',
      'cline',
      'gemini-cli',
      'openclaw',
      'kimi',
      'minimax-code',
    ]);
    expect(RUNTIME_ORDER.slice(0, 23).map((id) => RUNTIME_METADATA[id].label)).toEqual([
      'Claude Code',
      'Pi',
      'Kilo Code',
      'Codex',
      'DeepSeek Harness',
      'OMP',
      'ZCode',
      'Cursor',
      'Zed Editor',
      'Goose',
      'Free Code',
      'Grok Build',
      'Crush',
      'Factory AI Droid',
      'Roo Code',
      'Mimocode',
      'Qwen Code',
      'OpenCode',
      'Cline',
      'Gemini CLI',
      'Openclaw',
      'Kimi Code',
      'MiniMax Code',
    ]);
    expect(RUNTIME_ORDER.at(-1)).toBe('universal');
  });

  it('records config locations as metadata only — never as install markers', () => {
    for (const id of RUNTIME_ORDER.slice(0, 23)) {
      expect(RUNTIME_METADATA[id].config?.length, id).toBeGreaterThan(0);
    }
    for (const [id, meta] of Object.entries(RUNTIME_METADATA)) {
      const config = meta.config ?? [];
      const markerPaths = Object.values(meta.install).flatMap((marker) => [
        ...(marker?.commands ?? []),
        ...(marker?.commandDirs ?? []),
        ...(marker?.paths ?? []),
      ]);
      for (const p of config) {
        expect(path.isAbsolute(p), `${id}: ${p}`).toBe(true);
        expect(markerPaths, `${id}: ${p}`).not.toContain(p);
      }
    }
    // A config dir alone (Factory's `~/.factory`) is declared as config, not as an install form.
    expect(Object.keys(RUNTIME_METADATA.factory.install)).toEqual(['cli']);
    expect(RUNTIME_METADATA.factory.config?.every((p) => p.includes(`${path.sep}.factory${path.sep}`))).toBe(true);
  });

  it('the DSH desktop CLI dirs point at the app bundle launcher layout', () => {
    for (const dir of DSH_DESKTOP_CLI_DIRS) {
      expect(dir.endsWith(path.join('resources', 'runtime', 'cli', 'bin')), dir).toBe(true);
    }
  });

  it('well-known desktop CLI candidates follow the vendor layouts per platform', () => {
    const home = '/home/u';
    expect(clineDesktopCliCandidates('win32', home)).toEqual([
      path.join(home, 'AppData', 'Local', 'Cline', 'cline-cli.exe'),
    ]);
    expect(clineDesktopCliCandidates('win32', home, 'D:\\Local')).toEqual([
      'D:\\Local\\Cline\\cline-cli.exe',
    ]);
    // A blank LOCALAPPDATA falls back to the default location.
    expect(clineDesktopCliCandidates('win32', home, '   ')).toEqual([
      path.join(home, 'AppData', 'Local', 'Cline', 'cline-cli.exe'),
    ]);
    expect(clineDesktopCliCandidates('darwin', home)).toEqual([
      '/Applications/Cline.app/Contents/MacOS/cline-cli',
    ]);
    // No Linux desktop app exists: the npm CLI is reached via PATH instead.
    expect(clineDesktopCliCandidates('linux', home)).toEqual([]);
  });
});
