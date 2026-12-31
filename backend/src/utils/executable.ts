import fs from 'node:fs';
import path from 'node:path';

/**
 * Executable file names to probe for `base` inside a directory. On Windows a command is a file
 * with an executable suffix — scanning `base.cmd` is how a global npm/pnpm shim is found. A bare
 * `base` goes LAST: npm ships an extensionless POSIX script next to it, and picking that one
 * makes CreateProcess fail even though the command exists.
 */
export function executableNames(base: string): string[] {
  if (process.platform !== 'win32') return [base];
  const pathext = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  return [
    ...new Set([
      ...pathext.map((ext) => `${base}${ext}`),
      `${base}.cmd`,
      `${base}.exe`,
      `${base}.bat`,
      `${base}.com`,
      base,
    ]),
  ];
}

/** A real file the OS would execute (X_OK degrades to existence on Windows). */
export function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First executable among `commands` (bare names) found inside `dirs`. */
export function findExecutableInDirs(commands: readonly string[], dirs: readonly string[]): string | undefined {
  for (const command of commands) {
    const names = executableNames(command);
    for (const dir of dirs) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (isExecutableFile(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

/** First executable among `commands` (bare names) found on the inherited PATH. */
export function findExecutableOnPath(commands: readonly string[]): string | undefined {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return findExecutableInDirs(commands, dirs);
}
