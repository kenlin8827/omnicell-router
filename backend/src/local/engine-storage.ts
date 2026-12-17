import fs from 'node:fs';
import path from 'node:path';

/** Move an engine's former top-level home into engines/<id>. Invoked only
 * for engines that explicitly declare the legacy layout. No vendor names. */
export function migrateEngineStorage(home: string, engineId: string, legacyDirectory = engineId): void {
  const validName = (name: string) => /^[a-z0-9][a-z0-9-]*$/.test(name);
  if (!validName(engineId) || !validName(legacyDirectory) || ['engines', 'models', 'plugins', 'envs', 'capture', 'traces'].includes(legacyDirectory)) {
    throw new Error(`Invalid legacy engine directory: ${engineId}`);
  }
  const source = path.join(home, legacyDirectory);
  const target = path.join(home, 'engines', engineId);
  const pending = path.join(target, '.home-migration.json');
  if (!fs.existsSync(source) && !fs.existsSync(pending)) return;

  const relocate = (value: string): string => {
    if (!path.isAbsolute(value)) return value;
    const relative = path.relative(source, value);
    return relative === '' ? target
      : relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
        ? path.join(target, relative) : value;
  };
  const rewrite = (value: unknown): unknown => {
    if (typeof value === 'string') return relocate(value);
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item)]));
    }
    return value;
  };
  const readJson = (file: string): unknown => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
  // Moving a Python runtime or a cache while its server uses it can break a
  // surviving/adopted run. Refuse before changing anything; never kill it here.
  const runs = readJson(path.join(home, 'engines', 'runs.json'));
  const checkRuns = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const row = value as Record<string, unknown>;
    if (row.engine === engineId && typeof row.pid === 'number' && row.pid > 0) {
      let alive = true;
      try { process.kill(row.pid, 0); } catch (error) {
        alive = (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
      if (alive) throw new Error(`Stop engine ${engineId} (pid ${row.pid}) before migrating ${source} to ${target}`);
    }
    for (const child of Object.values(row)) checkRuns(child);
  };
  checkRuns(runs);

  // Plan the whole merge first. Never follow a link, replace an existing file,
  // or start a partially destructive merge before discovering a conflict.
  const moves: Array<[string, string]> = [];
  const directories: string[] = [];
  const plan = (from: string, to: string): void => {
    const stat = fs.lstatSync(from);
    const existing = fs.lstatSync(to, { throwIfNoEntry: false });
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new Error(`Engine storage conflict: ${to}`);
      if (!existing && from !== source) {
        moves.push([from, to]);
        return;
      }
      directories.push(from);
      for (const name of fs.readdirSync(from)) plan(path.join(from, name), path.join(to, name));
    } else {
      if (from === source || existing) throw new Error(`Engine storage conflict: ${to}`);
      moves.push([from, to]);
    }
  };
  if (fs.existsSync(source)) plan(source, target);

  const settingsPath = path.join(home, 'local-settings.json');
  const settings = readJson(settingsPath) as { modelsDir?: string } | undefined;
  const models = settings?.modelsDir ? path.resolve(settings.modelsDir) : path.join(home, 'models');
  const metadata = new Set([
    settingsPath,
    ...['installed.json', 'catalog-files.json'].map((name) => path.join(models, name)),
    ...['installed.json', 'shape-components.json', 'runs.json'].map((name) => path.join(home, 'engines', name)),
  ]);
  const collectConfigs = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    if (fs.lstatSync(dir).isSymbolicLink()) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) collectConfigs(path.join(dir, entry.name));
      else if (entry.isFile() && entry.name.endsWith('.json')) metadata.add(path.join(dir, entry.name));
    }
  };
  for (const root of [source, target]) {
    for (const dir of ['configs', 'run-configs', path.join('data', 'configs')]) collectConfigs(path.join(root, dir));
  }
  // Parse before moving too: a damaged registry must not leave paths dangling.
  const updates: Array<[string, string, number]> = [];
  for (const file of metadata) {
    const actualFile = fs.existsSync(file) ? file : relocate(file);
    const body = readJson(actualFile);
    if (body === undefined) continue;
    const next = rewrite(body);
    if (JSON.stringify(body) !== JSON.stringify(next)) {
      updates.push([relocate(file), `${JSON.stringify(next, null, 2)}\n`, fs.statSync(actualFile).mode & 0o777]);
    }
  }
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(pending, '{}\n', { mode: 0o600 });
  for (const dir of directories) fs.mkdirSync(relocate(dir), { recursive: true });
  for (const [from, to] of moves) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  }
  for (const [file, body, mode] of updates) {
    const staged = `${file}.engine-home-${process.pid}.tmp`;
    fs.writeFileSync(staged, body, { mode });
    fs.renameSync(staged, file);
  }
  for (const dir of directories.reverse()) fs.rmdirSync(dir);
  fs.unlinkSync(pending);
}
