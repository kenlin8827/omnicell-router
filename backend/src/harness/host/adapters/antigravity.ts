import { runtimeCliPath } from '../../../runtime/metadata.js';
import { BaseHostAdapter } from './base.js';
import type { PluginMarketplaceInstall, PluginSpec } from './types.js';

/**
 * Antigravity (Google) — plugin-only host adapter.
 * Published plugin form is `.antigravity-plugin/plugin.json`.
 * Native install command: `agy plugin install https://github.com/<repo>`.
 *
 * `agy` is not guaranteed on PATH: the installer/updater home (`~/.gemini/bin`, or
 * `%LOCALAPPDATA%\agy\bin`) is where the CLI actually lives on many machines, so the spawned
 * command resolves through the global runtime metadata table (`runtimeCliPath`).
 */
export class AntigravityAdapter extends BaseHostAdapter {
  readonly id = 'antigravity' as const;
  readonly extensionDir = '.antigravity-plugin';

  protected readonly extSpec: PluginSpec = {
    marketplace: { commands: [[runtimeCliPath('antigravity') ?? 'agy', 'plugin', 'install', '{url}']] },
  };

  supportedPluginSources(): ('github' | 'npm')[] {
    return ['github'];
  }

  override marketplaceSpec(): PluginMarketplaceInstall | null {
    // Resolve per read so an install while the gateway runs shows up without a restart.
    return { commands: [[runtimeCliPath('antigravity') ?? 'agy', 'plugin', 'install', '{url}']], interactive: false };
  }
}

export const antigravityAdapter = new AntigravityAdapter();
