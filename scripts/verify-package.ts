// Pre-publish gate: proves the packed tarball works from a CLEAN install.
//
// `bun run build` + `npm pack` only prove the workspace (where hoisted deps
// hide omissions) can assemble a tarball. A globally installed package resolves
// ONLY the root package.json dependencies, so a backend dependency declared in
// backend/package.json alone ships broken (0.11.1 ignored backend/dist,
// 0.11.2 missed json5 / pg / mysql2 / @grpc/* / @iarna/toml / MCP SDK).
//
// This script packs the current build, installs it into a temp directory with
// npm, runs the CLI entry and resolves EVERY bare import in backend/dist from
// the installed copy. Any failure aborts before upload.
//
//   bun --no-env-file scripts/verify-package.ts
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const run = (cmd: string, args: string[], cwd: string) => {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
  return { ok: res.status === 0, out: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() };
};
const fail = (msg: string): never => {
  console.error(`[verify-package] FAIL: ${msg}`);
  process.exit(1);
};

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const backendPkg = JSON.parse(readFileSync(join(root, 'backend/package.json'), 'utf8'));
const rootDeps = pkg.dependencies ?? {};
const undeclared = Object.keys(backendPkg.dependencies ?? {}).filter((d) => !(d in rootDeps));
if (undeclared.length) fail(`backend dependencies missing from root package.json: ${undeclared.join(', ')}`);

const work = mkdtempSync(join(tmpdir(), 'ocr-verify-package-'));
try {
  const packDir = join(work, 'pack');
  const appDir = join(work, 'app');
  mkdirSync(packDir);
  mkdirSync(appDir);
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'ocr-verify', private: true }));

  const packed = run('npm', ['pack', '--pack-destination', packDir], root);
  if (!packed.ok) fail(`npm pack failed:\n${packed.out}`);
  const tgz = join(packDir, `omnicell-router-${pkg.version}.tgz`);

  const installed = run('npm', ['install', '--no-audit', '--no-fund', '--no-package-lock', tgz], appDir);
  if (!installed.ok) fail(`clean npm install failed:\n${installed.out}`);

  const pkgRoot = join(appDir, 'node_modules', 'omnicell-router');
  const mustExist = [
    'bin/ocr.js',
    'backend/dist/cli/index.js',
    'backend/dist/index.js',
    `frontend/dist/index.html`,
  ];
  for (const rel of mustExist) {
    try {
      readFileSync(join(pkgRoot, rel));
    } catch {
      fail(`tarball is missing ${rel}`);
    }
  }

  const help = run('node', [join(pkgRoot, 'bin/ocr.js'), '--help'], appDir);
  if (!help.ok || !/USAGE:/.test(help.out)) fail(`CLI entry failed after clean install:\n${help.out}`);

  const dist = join(pkgRoot, 'backend/dist');
  const specs = new Set<string>();
  const collectSpecs = (text: string): void => {
    const sf = ts.createSourceFile('module.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        specs.add(node.moduleSpecifier.text);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        specs.add(node.moduleReference.expression.text);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        specs.add((node.arguments[0] as ts.StringLiteral).text);
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        specs.add((node.arguments[0] as ts.StringLiteral).text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  };
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.js')) collectSpecs(readFileSync(p, 'utf8'));
    }
  };
  walk(dist);
  for (const s of [...specs]) if (s.startsWith('.') || s.startsWith('node:') || s.startsWith('/')) specs.delete(s);
  if (specs.size === 0) fail('no imports found in backend/dist — is the build present?');

  const probe = join(appDir, 'probe.mjs');
  writeFileSync(
    probe,
    `import { pathToFileURL } from 'node:url';\n` +
      `const base = pathToFileURL(${JSON.stringify(join(dist, 'index.js'))}).href;\n` +
      `const specs = ${JSON.stringify([...specs].sort())};\n` +
      `const missing = [];\n` +
      `for (const s of specs) { try { await import.meta.resolve(s, base); } catch { missing.push(s); } }\n` +
      `if (missing.length) { console.error(missing.join('\\n')); process.exit(1); }\n` +
      `console.log(specs.length);\n`,
  );
  const resolved = run('node', [probe], appDir);
  if (!resolved.ok) fail(`unresolvable imports from clean install:\n${resolved.out}`);

  console.log(
    `[verify-package] OK: omnicell-router@${pkg.version} installs clean, CLI runs, ${resolved.out.trim()} bare imports resolve`,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
