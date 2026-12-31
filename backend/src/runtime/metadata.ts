import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessHostId } from '../harness/types.js';
import { findExecutableInDirs, findExecutableOnPath, isExecutableFile } from '../utils/executable.js';

/**
 * Global runtime metadata table — the ONE place every surface reads a runtime's product label,
 * install programs and default config locations from.
 *
 * `CLIENT_RUNTIME_ORDER` is the product-list order of the 23 client runtimes; `RUNTIME_ORDER` is
 * that list followed by the extra runtimes this build still detects, then `universal` last. Every
 * display/sort order (harness rail, Clients roster) derives from it, and the `/api/admin/clients`
 * roster reads labels/order/config metadata from this table.
 *
 * A runtime reaches a machine in three forms, each measured by PROGRAM EXISTENCE:
 *
 *   · cli     — a command-line executable on PATH or in a known install dir
 *   · desktop — a standalone desktop app that ships the runtime
 *   · ide     — an IDE/editor that embeds the runtime
 *
 * `config` documents the global config files/dirs a runtime reads on the current platform, as
 * catalog metadata only: a config directory (`~/.factory`) or a shared skills tree
 * (`~/.agents/skills`) NEVER marks a runtime installed — leftovers from an uninstalled product
 * must not show up as present.
 *
 * Consumers:
 *   · the harness host rail (`/api/admin/harness/hosts` → `detected`, `installed`)
 *   · the Clients roster's version probes (`resolveRuntimeCliCommand`): a version command's
 *     executable resolves through the same markers, so a CLI that lives off PATH (a desktop
 *     bundle's launcher, an installer home) is found instead of reported `missing`
 *
 * `universal` is not a program (it is the shared `.agents/skills` tree) and is pinned present.
 */
export type RuntimeId =
  | HarnessHostId
  | 'hermes'
  | 'zcode'
  | 'kilo-code'
  | 'goose'
  | 'free-code'
  | 'crush'
  | 'roo-code'
  | 'mimocode'
  | 'qwen-code'
  | 'minimax-code'
  | 'vscode'
  | 'workbuddy'
  | 'browserkitten';

/** How one install form is found on disk. */
export interface ProgramMarker {
  /** Executable names probed on PATH (Windows suffixes are appended by the probe). */
  commands?: readonly string[];
  /** Extra directories searched for `commands` (installer / updater / package-manager homes). */
  commandDirs?: readonly string[];
  /** Absolute program artifacts: an executable file, app bundle, or install root. */
  paths?: readonly string[];
}

export interface RuntimeInstallMarkers {
  cli?: ProgramMarker;
  desktop?: ProgramMarker;
  ide?: ProgramMarker;
}

export interface RuntimeMetadata {
  /** Console product label (the harness rail reads this; a client hook may carry a hook-specific
   *  displayName of its own). */
  label: string;
  /** Program-existence markers per install form. Detection reads ONLY this field. */
  install: RuntimeInstallMarkers;
  /** Global config files/dirs (metadata only — NEVER consulted by install detection). */
  config?: readonly string[];
  /** Version probe command for metadata-only roster rows. Hooked adapters declare their own
   *  `versionCmd`; this keeps the read-only rows on the same detection contract. */
  versionCmd?: readonly string[];
}

export interface RuntimeInstallState {
  /** Any form is present — the console's installed/not-installed split. */
  detected: boolean;
  cli: boolean;
  desktop: boolean;
  ide: boolean;
}

const HOME = os.homedir();
const IS_WINDOWS = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const LOCAL_APP_DATA = process.env.LOCALAPPDATA?.trim() || path.join(HOME, 'AppData', 'Local');
const ROAMING_APP_DATA = process.env.APPDATA?.trim() || path.join(HOME, 'AppData', 'Roaming');
const PROGRAMS_DIR = path.join(LOCAL_APP_DATA, 'Programs');
const USER_APPS_DIR = path.join(HOME, 'Applications');
const USER_LOCAL_BIN = path.join(HOME, '.local', 'bin');
const XDG_CONFIG_DIR = process.env.XDG_CONFIG_HOME?.trim() || path.join(HOME, '.config');
const VSCODE_USER_DIR = IS_WINDOWS
  ? path.join(ROAMING_APP_DATA, 'Code', 'User')
  : IS_MAC
    ? path.join(HOME, 'Library', 'Application Support', 'Code', 'User')
    : path.join(XDG_CONFIG_DIR, 'Code', 'User');

/** Installer homes not guaranteed to be on PATH; probed after PATH for every CLI runtime. */
const CLI_DIRS: readonly string[] = [
  USER_LOCAL_BIN,
  path.join(HOME, '.bun', 'bin'),
  ...(IS_WINDOWS
    ? [path.join(ROAMING_APP_DATA, 'npm'), path.join(LOCAL_APP_DATA, 'Microsoft', 'WinGet', 'Links')]
    : ['/usr/local/bin', '/opt/homebrew/bin']),
];

const AGY_CLI_DIRS: readonly string[] = [
  ...(IS_WINDOWS ? [path.join(LOCAL_APP_DATA, 'agy', 'bin')] : [USER_LOCAL_BIN]),
  path.join(HOME, '.gemini', 'bin'),
];

/**
 * The vendor's desktop-bundled `cline-cli` path per platform (Cline desktop app layout).
 * No Linux desktop app exists: there the npm CLI is reached via PATH instead.
 */
export function clineDesktopCliCandidates(
  platform: NodeJS.Platform,
  homeDir: string,
  localAppData?: string
): string[] {
  if (platform === 'win32') {
    return [path.join(localAppData?.trim() || path.join(homeDir, 'AppData', 'Local'), 'Cline', 'cline-cli.exe')];
  }
  if (platform === 'darwin') {
    return ['/Applications/Cline.app/Contents/MacOS/cline-cli'];
  }
  return [];
}

/**
 * Install roots for the ZCode desktop app. `ZCODE_INSTALL_DIR` is the escape hatch for custom
 * locations (and the test seam; it may point at an install root, a macOS `.app`, an `app.asar`, or
 * an `.AppImage`). Windows NSIS installs can live on any drive, so the uninstall registry is
 * consulted separately; Linux packages install to `/opt/ZCode`; macOS ships `ZCode.app` in
 * `/Applications` or the user's `~/Applications`.
 */
export function zcodeInstallRoots(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): string[] {
  const override = env.ZCODE_INSTALL_DIR?.trim();
  if (override) return [path.resolve(override)];
  if (platform === 'win32') {
    const p = path.win32;
    const roots: string[] = [];
    const local = env.LOCALAPPDATA?.trim() || p.join(home, 'AppData', 'Local');
    roots.push(p.join(local, 'Programs', 'ZCode'));
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432'] as const) {
      const dir = env[key]?.trim();
      if (dir) roots.push(p.join(dir, 'ZCode'));
    }
    return [...new Set(roots)];
  }
  const p = path.posix;
  if (platform === 'darwin') {
    return [p.join('/Applications', 'ZCode.app'), p.join(home, 'Applications', 'ZCode.app')];
  }
  return [
    '/opt/ZCode',
    '/opt/zcode',
    '/usr/lib/zcode',
    '/usr/share/zcode',
    p.join(home, '.local', 'opt', 'ZCode'),
  ];
}

const DSH_TAIL = ['resources', 'runtime', 'cli', 'bin'];
const DSH_DESKTOP_ROOTS: readonly string[] = IS_WINDOWS
  ? [
      path.join(PROGRAMS_DIR, 'DeepSeek Harness'),
      path.join(LOCAL_APP_DATA, 'DeepSeek Harness'),
      ...(process.env.ProgramFiles ? [path.join(process.env.ProgramFiles, 'DeepSeek Harness')] : []),
      ...(process.env['ProgramFiles(x86)']
        ? [path.join(process.env['ProgramFiles(x86)'] as string, 'DeepSeek Harness')]
        : []),
      ...(process.env.ProgramW6432 ? [path.join(process.env.ProgramW6432, 'DeepSeek Harness')] : []),
    ]
  : IS_MAC
    ? [
        path.join('/Applications/DeepSeek Harness.app/Contents'),
        path.join(USER_APPS_DIR, 'DeepSeek Harness.app/Contents'),
      ]
    : [path.join(HOME, '.local', 'share', 'DeepSeek Harness'), path.join('/opt', 'DeepSeek Harness')];

/** The desktop-bundled `dsh` launcher dirs (cli/paths.ts targets the desktop profile with these). */
export const DSH_DESKTOP_CLI_DIRS: readonly string[] = DSH_DESKTOP_ROOTS.map((root) =>
  path.join(root, ...DSH_TAIL)
);

const DSH_PACKAGE_DIRS: readonly string[] = IS_WINDOWS
  ? [
      path.join(LOCAL_APP_DATA, 'pnpm'),
      path.join(LOCAL_APP_DATA, 'Yarn', 'bin'),
      path.join(LOCAL_APP_DATA, 'Volta', 'bin'),
      path.join(LOCAL_APP_DATA, 'Microsoft', 'WinGet', 'Links'),
      path.join(LOCAL_APP_DATA, 'Microsoft', 'WindowsApps'),
      path.join(ROAMING_APP_DATA, 'npm'),
      path.join(HOME, '.bun', 'bin'),
      path.join(HOME, '.asdf', 'shims'),
      path.join(HOME, 'scoop', 'shims'),
      path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'chocolatey', 'bin'),
    ]
  : IS_MAC
    ? [
        '/usr/local/bin',
        '/opt/homebrew/bin',
        path.join(HOME, '.bun', 'bin'),
        path.join(HOME, '.yarn', 'bin'),
        path.join(HOME, '.volta', 'bin'),
        path.join(HOME, '.npm-global', 'bin'),
        path.join(HOME, '.asdf', 'shims'),
        path.join(HOME, '.local', 'share', 'mise', 'shims'),
        path.join(HOME, 'Library', 'pnpm'),
      ]
    : [
        '/usr/local/bin',
        '/usr/bin',
        '/snap/bin',
        path.join(HOME, '.local', 'share', 'pnpm'),
        path.join(HOME, '.bun', 'bin'),
        path.join(HOME, '.yarn', 'bin'),
        path.join(HOME, '.volta', 'bin'),
        path.join(HOME, '.npm-global', 'bin'),
        path.join(HOME, '.asdf', 'shims'),
        path.join(HOME, '.local', 'share', 'mise', 'shims'),
      ];

const DSH_ENV_PREFIX_DIRS: readonly string[] = [
  process.env.PNPM_HOME,
  process.env.NPM_CONFIG_PREFIX,
  process.env.npm_config_prefix,
]
  .filter((prefix): prefix is string => !!prefix && prefix.trim().length > 0)
  .flatMap((prefix) => [path.join(prefix, 'bin'), prefix]);

const CLINE_CLI_PATHS = clineDesktopCliCandidates(process.platform, HOME, process.env.LOCALAPPDATA);
const ZCODE_DESKTOP_ROOTS = zcodeInstallRoots(process.env, process.platform, HOME);

/**
 * The 23 client runtimes shown in product-list order by the Clients roster. This is the primary
 * section of the global catalog; `/api/admin/clients` does not keep a second list.
 */
export const CLIENT_RUNTIME_ORDER = [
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
] as const satisfies readonly RuntimeId[];

/** Extra runtimes kept after the client list, then the shared skills tree (`universal`) last. */
export const EXTRA_RUNTIME_ORDER = [
  'antigravity',
  'hermes',
  'vscode',
  'workbuddy',
  'browserkitten',
  'universal',
] as const satisfies readonly RuntimeId[];

/**
 * Ordered runtime catalog — the client product list, then the extra runtimes, then `universal`.
 * Both the harness rail and the Clients roster derive their display/sort order from this array;
 * `RUNTIME_METADATA` is written in the same order.
 */
export const RUNTIME_ORDER = [
  ...CLIENT_RUNTIME_ORDER,
  ...EXTRA_RUNTIME_ORDER,
] as const satisfies readonly RuntimeId[];

export const RUNTIME_METADATA: Record<RuntimeId, RuntimeMetadata> = {
  claude: {
    label: 'Claude Code',
    install: { cli: { commands: ['claude'], commandDirs: CLI_DIRS } },
    config: [path.join(HOME, '.claude.json'), path.join(HOME, '.claude', 'settings.json')],
  },

  pi: {
    label: 'Pi',
    install: { cli: { commands: ['pi'], commandDirs: CLI_DIRS } },
    config: [
      path.join(HOME, '.pi', 'agent', 'models.json'),
      path.join(HOME, '.pi', 'agent', 'settings.json'),
      path.join(HOME, '.pi', 'agent', 'mcp.json'),
    ],
  },

  'kilo-code': {
    label: 'Kilo Code',
    versionCmd: ['kilo', '--version'],
    install: {
      cli: { commands: ['kilo'], commandDirs: [...CLI_DIRS, path.join(HOME, '.kilo', 'bin')] },
      desktop: {
        paths: [
          ...(IS_WINDOWS ? [path.join(LOCAL_APP_DATA, 'KiloDesktop')] : []),
          ...(IS_MAC ? ['/Applications/Kilo.app', path.join(USER_APPS_DIR, 'Kilo.app')] : []),
          ...(!IS_WINDOWS && !IS_MAC ? ['/usr/bin/kilo-desktop'] : []),
        ],
      },
    },
    config: [
      path.join(XDG_CONFIG_DIR, 'kilo', 'kilo.jsonc'),
      path.join(XDG_CONFIG_DIR, 'kilo', 'kilo.json'),
    ],
  },

  codex: {
    label: 'Codex',
    install: { cli: { commands: ['codex'], commandDirs: CLI_DIRS } },
    config: [path.join(HOME, '.codex', 'config.toml'), path.join(HOME, '.codex', 'auth.json')],
  },

  dsh: {
    label: 'DeepSeek Harness',
    install: {
      cli: {
        commands: ['dsh'],
        commandDirs: [...DSH_DESKTOP_CLI_DIRS, ...DSH_PACKAGE_DIRS, ...DSH_ENV_PREFIX_DIRS, ...CLI_DIRS],
      },
      desktop: { paths: DSH_DESKTOP_ROOTS },
    },
    config: [path.join(HOME, '.dsh', 'profiles')],
  },

  omp: {
    label: 'OMP',
    install: {
      cli: { commands: ['omp'], commandDirs: CLI_DIRS },
      desktop: {
        paths: [
          ...(IS_WINDOWS ? [path.join(PROGRAMS_DIR, 'OMP Studio')] : []),
          ...(IS_MAC ? ['/Applications/OMP Studio.app', path.join(USER_APPS_DIR, 'OMP Studio.app')] : []),
        ],
      },
    },
    config: [
      path.join(HOME, '.omp', 'agent', 'models.yml'),
      path.join(HOME, '.omp', 'agent', 'models.yaml'),
      path.join(HOME, '.omp', 'agent', 'mcp.json'),
      path.join(HOME, '.omp', 'agent', 'config.yml'),
    ],
  },

  zcode: {
    label: 'ZCode',
    install: {
      cli: { commands: ['zcode'], commandDirs: CLI_DIRS },
      desktop: { paths: ZCODE_DESKTOP_ROOTS },
    },
    config: [path.join(HOME, '.zcode', 'v2', 'provider_config.json')],
  },

  cursor: {
    label: 'Cursor',
    versionCmd: ['cursor', '--version'],
    install: {
      cli: { commands: ['cursor'], commandDirs: CLI_DIRS },
      ide: {
        paths: [
          ...(IS_WINDOWS ? [path.join(PROGRAMS_DIR, 'cursor', 'Cursor.exe')] : []),
          ...(IS_MAC ? ['/Applications/Cursor.app', path.join(USER_APPS_DIR, 'Cursor.app')] : []),
        ],
      },
    },
    config: [path.join(HOME, '.cursor', 'mcp.json')],
  },

  zed: {
    label: 'Zed Editor',
    versionCmd: ['zed', '--version'],
    install: {
      cli: {
        commands: ['zed'],
        commandDirs: [...CLI_DIRS, ...(IS_WINDOWS ? [path.join(PROGRAMS_DIR, 'Zed', 'bin')] : [])],
      },
      ide: {
        paths: [
          ...(IS_WINDOWS ? [path.join(PROGRAMS_DIR, 'Zed', 'Zed.exe')] : []),
          ...(IS_MAC ? ['/Applications/Zed.app', path.join(USER_APPS_DIR, 'Zed.app')] : []),
        ],
      },
    },
    config: [
      IS_WINDOWS
        ? path.join(ROAMING_APP_DATA, 'Zed', 'settings.json')
        : path.join(XDG_CONFIG_DIR, 'zed', 'settings.json'),
    ],
  },

  goose: {
    label: 'Goose',
    versionCmd: ['goose', '--version'],
    install: {
      cli: { commands: ['goose'], commandDirs: [...CLI_DIRS, path.join(HOME, 'goose')] },
      desktop: {
        paths: [
          ...(IS_WINDOWS ? [path.join(PROGRAMS_DIR, 'Goose', 'Goose.exe')] : []),
          ...(IS_MAC ? ['/Applications/Goose.app', path.join(USER_APPS_DIR, 'Goose.app')] : []),
        ],
      },
    },
    config: [
      IS_WINDOWS
        ? path.join(ROAMING_APP_DATA, 'Block', 'goose', 'config', 'config.yaml')
        : path.join(XDG_CONFIG_DIR, 'goose', 'config.yaml'),
    ],
  },

  'free-code': {
    label: 'Free Code',
    versionCmd: ['free-code', '--version'],
    install: { cli: { commands: ['free-code'], commandDirs: CLI_DIRS } },
    config: [path.join(HOME, '.free-code', 'config.yaml')],
  },

  grok: {
    label: 'Grok Build',
    install: { cli: { commands: ['grok'], commandDirs: [...CLI_DIRS, path.join(HOME, '.grok', 'bin')] } },
    config: [
      path.join(HOME, '.grok', 'config.toml'),
      path.join(HOME, '.grok', 'settings.json'),
    ],
  },

  crush: {
    label: 'Crush',
    versionCmd: ['crush', '--version'],
    install: { cli: { commands: ['crush'], commandDirs: [...CLI_DIRS, path.join(HOME, 'go', 'bin')] } },
    config: [
      path.join(XDG_CONFIG_DIR, 'crush', 'crushrc'),
      path.join(XDG_CONFIG_DIR, 'crush', 'crush.json'),
    ],
  },

  factory: {
    label: 'Factory AI Droid',
    versionCmd: ['droid', '--version'],
    install: { cli: { commands: ['droid'], commandDirs: CLI_DIRS } },
    config: [
      path.join(HOME, '.factory', 'settings.json'),
      path.join(HOME, '.factory', 'mcp.json'),
    ],
  },

  'roo-code': {
    label: 'Roo Code',
    versionCmd: ['roo', '--version'],
    install: { cli: { commands: ['roo'], commandDirs: [...CLI_DIRS, path.join(HOME, '.roo', 'cli', 'bin')] } },
    config: [path.join(HOME, '.roo', 'cli-settings.json')],
  },

  mimocode: {
    label: 'Mimocode',
    versionCmd: ['mimo', '--version'],
    install: { cli: { commands: ['mimo'], commandDirs: [...CLI_DIRS, path.join(HOME, '.mimocode', 'bin')] } },
    config: [
      path.join(XDG_CONFIG_DIR, 'mimocode', 'mimocode.json'),
      path.join(XDG_CONFIG_DIR, 'mimocode', 'mimocode.jsonc'),
      path.join(XDG_CONFIG_DIR, 'mimocode', 'config.json'),
    ],
  },

  'qwen-code': {
    label: 'Qwen Code',
    versionCmd: ['qwen', '--version'],
    install: {
      cli: {
        commands: ['qwen'],
        commandDirs: [
          ...CLI_DIRS,
          ...(IS_WINDOWS ? [path.join(LOCAL_APP_DATA, 'qwen-code', 'bin')] : []),
        ],
      },
      desktop: {
        paths: [
          ...(IS_WINDOWS ? [path.join(LOCAL_APP_DATA, 'Qwen Code Desktop')] : []),
          ...(IS_MAC
            ? ['/Applications/Qwen Code Desktop.app', path.join(USER_APPS_DIR, 'Qwen Code Desktop.app')]
            : []),
        ],
      },
    },
    config: [path.join(HOME, '.qwen', 'settings.json')],
  },

  opencode: {
    label: 'OpenCode',
    install: {
      cli: { commands: ['opencode'], commandDirs: [...CLI_DIRS, path.join(HOME, '.opencode', 'bin')] },
    },
    config: [
      path.join(XDG_CONFIG_DIR, 'opencode', 'opencode.jsonc'),
      path.join(XDG_CONFIG_DIR, 'opencode', 'opencode.json'),
      path.join(HOME, '.opencode', 'opencode.json'),
    ],
  },

  cline: {
    label: 'Cline',
    install: {
      cli: { commands: ['cline'], commandDirs: CLI_DIRS, paths: CLINE_CLI_PATHS },
      desktop: {
        paths: [
          ...(IS_WINDOWS ? [path.join(LOCAL_APP_DATA, 'Cline', 'cline-app.exe')] : []),
          ...(IS_MAC ? ['/Applications/Cline.app', path.join(USER_APPS_DIR, 'Cline.app')] : []),
        ],
      },
    },
    config: [
      path.join(HOME, '.cline', 'data', 'settings', 'providers.json'),
      path.join(HOME, '.cline', 'data', 'settings', 'models.json'),
      path.join(HOME, '.cline', 'data', 'settings', 'global-settings.json'),
      path.join(HOME, '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
    ],
  },

  'gemini-cli': {
    label: 'Gemini CLI',
    versionCmd: ['gemini', '--version'],
    install: { cli: { commands: ['gemini'], commandDirs: CLI_DIRS } },
    config: [path.join(HOME, '.gemini', 'settings.json')],
  },

  openclaw: {
    label: 'Openclaw',
    install: { cli: { commands: ['openclaw'], commandDirs: CLI_DIRS } },
    config: [path.join(HOME, '.openclaw', 'openclaw.json')],
  },

  kimi: {
    label: 'Kimi Code',
    install: { cli: { commands: ['kimi'], commandDirs: [...CLI_DIRS, path.join(HOME, '.kimi-code', 'bin')] } },
    config: [
      path.join(HOME, '.kimi-code', 'config.toml'),
      path.join(HOME, '.kimi-code', 'mcp.json'),
    ],
  },

  'minimax-code': {
    label: 'MiniMax Code',
    versionCmd: ['mcode', '--version'],
    install: {
      cli: {
        commands: ['mcode'],
        commandDirs: [...CLI_DIRS, path.join(HOME, '.minimax-code', 'bin')],
      },
      // Official desktop builds ship for Windows and macOS; Linux and WSL use the CLI installer.
      desktop: {
        paths: [
          ...(IS_WINDOWS
            ? [
                path.join(PROGRAMS_DIR, 'MiniMax Code', 'MiniMax Code.exe'),
                ...(process.env.ProgramFiles
                  ? [path.join(process.env.ProgramFiles, 'MiniMax Code', 'MiniMax Code.exe')]
                  : []),
                ...(process.env['ProgramFiles(x86)']
                  ? [
                      path.join(
                        process.env['ProgramFiles(x86)'] as string,
                        'MiniMax Code',
                        'MiniMax Code.exe'
                      ),
                    ]
                  : []),
              ]
            : []),
          ...(IS_MAC
            ? ['/Applications/MiniMax Code.app', path.join(USER_APPS_DIR, 'MiniMax Code.app')]
            : []),
        ],
      },
    },
    config: [path.join(HOME, '.minimax', 'config.yaml')],
  },

  // Extra runtimes kept after the client list, in their previous relative order.
  antigravity: {
    label: 'Antigravity',
    versionCmd: ['agy', '--version'],
    install: {
      cli: { commands: ['agy'], commandDirs: AGY_CLI_DIRS },
      desktop: {
        paths: [
          ...(IS_WINDOWS ? [path.join(PROGRAMS_DIR, 'antigravity', 'Antigravity.exe')] : []),
          ...(IS_MAC ? ['/Applications/Antigravity.app', path.join(USER_APPS_DIR, 'Antigravity.app')] : []),
        ],
      },
      ide: {
        paths: [
          ...(IS_WINDOWS ? [path.join(PROGRAMS_DIR, 'Antigravity IDE', 'Antigravity IDE.exe')] : []),
          ...(IS_MAC
            ? ['/Applications/Antigravity IDE.app', path.join(USER_APPS_DIR, 'Antigravity IDE.app')]
            : []),
        ],
      },
    },
    config: [
      path.join(HOME, '.gemini', 'config', 'config.json'),
      path.join(HOME, '.gemini', 'config', 'mcp_config.json'),
    ],
  },

  hermes: {
    label: 'Hermes Agent',
    install: { cli: { commands: ['hermes'], commandDirs: CLI_DIRS } },
    config: [
      IS_WINDOWS
        ? path.join(LOCAL_APP_DATA, 'hermes', 'config.yaml')
        : path.join(HOME, '.hermes', 'config.yaml'),
    ],
  },

  vscode: {
    label: 'Visual Studio Code',
    install: {
      cli: { commands: ['code'], commandDirs: CLI_DIRS },
      ide: {
        paths: [
          ...(IS_WINDOWS
            ? [
                path.join(PROGRAMS_DIR, 'Microsoft VS Code', 'Code.exe'),
                ...(process.env.ProgramFiles
                  ? [path.join(process.env.ProgramFiles, 'Microsoft VS Code', 'Code.exe')]
                  : []),
                ...(process.env['ProgramFiles(x86)']
                  ? [
                      path.join(
                        process.env['ProgramFiles(x86)'] as string,
                        'Microsoft VS Code',
                        'Code.exe'
                      ),
                    ]
                  : []),
              ]
            : []),
          ...(IS_MAC
            ? ['/Applications/Visual Studio Code.app', path.join(USER_APPS_DIR, 'Visual Studio Code.app')]
            : []),
          ...(!IS_WINDOWS && !IS_MAC
            ? [
                '/usr/share/code',
                '/usr/lib/code',
                '/usr/lib64/code',
                '/opt/visual-studio-code',
                '/snap/code/current',
              ]
            : []),
        ],
      },
    },
    config: [
      path.join(VSCODE_USER_DIR, 'chatLanguageModels.json'),
      path.join(VSCODE_USER_DIR, 'settings.json'),
    ],
  },

  workbuddy: {
    label: 'WorkBuddy',
    install: {
      desktop: {
        paths: [
          ...(IS_WINDOWS
            ? [
                path.join(PROGRAMS_DIR, 'WorkBuddy'),
                ...(process.env.ProgramFiles ? [path.join(process.env.ProgramFiles, 'WorkBuddy')] : []),
                ...(process.env['ProgramFiles(x86)']
                  ? [path.join(process.env['ProgramFiles(x86)'] as string, 'WorkBuddy')]
                  : []),
              ]
            : []),
        ],
      },
    },
    config: [
      path.join(HOME, '.workbuddy', 'models.json'),
      path.join(HOME, '.workbuddy-ai', 'models.json'),
      path.join(HOME, '.codebuddy', 'models.json'),
    ],
  },

  // Browser extension shipped into browser profiles: no standalone program or config file.
  browserkitten: {
    label: 'BrowserKitten',
    install: {},
  },

  // Shared `.agents/skills` tree, not a program: runtimeInstallState() pins it present.
  universal: { label: 'Universal', install: {} },
};

/** Row for an id (package client ids have none; core and catalog ids do). */
export function runtimeMetadata(id: string): RuntimeMetadata | undefined {
  return Object.hasOwn(RUNTIME_METADATA, id) ? RUNTIME_METADATA[id as RuntimeId] : undefined;
}

/** Resolve one CLI marker: PATH first, then its install dirs, then absolute program paths. */
function resolveCliMarker(cli: ProgramMarker): string | undefined {
  if (cli.commands?.length) {
    const onPath = findExecutableOnPath(cli.commands);
    if (onPath) return onPath;
    if (cli.commandDirs?.length) {
      const inDirs = findExecutableInDirs(cli.commands, cli.commandDirs);
      if (inDirs) return inDirs;
    }
  }
  return cli.paths?.find((p) => isExecutableFile(p));
}

/** Program existence for one install form. Config dirs are deliberately not part of a marker. */
export function probeProgramMarker(marker: ProgramMarker | undefined): boolean {
  if (!marker) return false;
  if (marker.paths?.some((p) => fs.existsSync(p))) return true;
  if (marker.commands?.length) {
    if (findExecutableOnPath(marker.commands)) return true;
    if (marker.commandDirs?.length && findExecutableInDirs(marker.commands, marker.commandDirs)) return true;
  }
  return false;
}

/** The runtime's install form breakdown; unknown ids (package clients) report not present. */
export function runtimeInstallState(id: string): RuntimeInstallState {
  if (id === 'universal') return { detected: true, cli: false, desktop: false, ide: false };
  const install = runtimeMetadata(id)?.install;
  const cli = probeProgramMarker(install?.cli);
  const desktop = probeProgramMarker(install?.desktop);
  const ide = probeProgramMarker(install?.ide);
  return { detected: cli || desktop || ide, cli, desktop, ide };
}

/** Absolute CLI executable for a runtime, or undefined when no install form carries one. */
export function runtimeCliPath(id: string): string | undefined {
  const cli = runtimeMetadata(id)?.install.cli;
  return cli ? resolveCliMarker(cli) : undefined;
}

/**
 * Resolve a version-probe command name (`['claude', '--version']` → `claude`) through the table:
 * the returned absolute executable replaces the bare command so a CLI living in a known install
 * dir or desktop bundle is probed instead of answered `missing`. Absolute inputs and unknown
 * commands return undefined (caller keeps its own command).
 */
export function resolveRuntimeCliCommand(command: string): string | undefined {
  if (!command || path.isAbsolute(command)) return undefined;
  for (const meta of Object.values(RUNTIME_METADATA)) {
    const cli = meta.install.cli;
    if (cli?.commands?.includes(command)) return resolveCliMarker(cli);
  }
  return undefined;
}
