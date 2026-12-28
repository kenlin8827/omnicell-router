import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ICON_SIZE, scaledPx } from './icon-size';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPOGRAPHY_CSS = path.resolve(SRC_ROOT, 'styles/typography.css');
const SHELL_CSS = path.resolve(SRC_ROOT, 'styles/shell.css');
const INDEX_CSS = path.resolve(SRC_ROOT, 'styles/index.css');
const DYNAMIC_LUCIDE_TAGS = new Set(['Icon', 'GroupIcon', 'NavIcon', 'NodeIcon', 'RowIcon']);

function collectTsxFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectTsxFiles(full));
    else if (entry.isFile() && full.endsWith('.tsx')) files.push(full);
  }
  return files;
}

function findNumericLucideSizes(): string[] {
  const violations: string[] = [];
  for (const file of collectTsxFiles(SRC_ROOT)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes('lucide-react') && !text.match(/<(?:Icon|GroupIcon|NavIcon|NodeIcon|RowIcon)\b/)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const lucideNames = new Set<string>();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      if (!ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'lucide-react') continue;
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const specifier of clause.namedBindings.elements) {
          if (!specifier.isTypeOnly) lucideNames.add(specifier.name.text);
        }
      }
    }
    const targets = new Set([...lucideNames, ...DYNAMIC_LUCIDE_TAGS]);
    const visit = (node: ts.Node) => {
      if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
        const tag = node.tagName;
        if (ts.isIdentifier(tag) && targets.has(tag.text)) {
          for (const prop of node.attributes.properties) {
            if (!ts.isJsxAttribute(prop) || prop.name.getText(source) !== 'size') continue;
            const initializer = prop.initializer;
            if (!initializer || !ts.isJsxExpression(initializer)) continue;
            if (initializer.expression && ts.isNumericLiteral(initializer.expression)) {
              const { line } = source.getLineAndCharacterOfPosition(prop.getStart(source));
              violations.push(`${path.relative(SRC_ROOT, file)}:${line + 1} <${tag.text} size={${initializer.expression.text}}>`);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

describe('icon size scale', () => {
  it('maps every tier to a scaled icon token', () => {
    expect(Object.keys(ICON_SIZE)).toEqual(['2xs', 'xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl']);
    for (const [tier, value] of Object.entries(ICON_SIZE)) {
      expect(value).toMatch(new RegExp(`^var\\(--icon-${tier}, \\d+px\\)$`));
    }
    expect(scaledPx(16)).toBe('calc(16px * var(--font-scale, 1))');
  });

  it('never passes a numeric pixel size to a Lucide icon', () => {
    expect(findNumericLucideSizes()).toEqual([]);
  }, 20_000);

  it('keeps the text scale at or above the 11px readability floor', () => {
    const css = fs.readFileSync(TYPOGRAPHY_CSS, 'utf8');
    const scale = Object.fromEntries(
      [...css.matchAll(/(--text-[a-z0-9]+):\s*calc\((\d+)px \* var\(--font-scale\)\);/g)]
        .map(([, name, px]) => [name, Number(px)]),
    );
    expect(scale).toEqual({
      '--text-2xs': 11,
      '--text-xs': 12,
      '--text-sm': 13,
      '--text-md': 14,
      '--text-lg': 16,
      '--text-xl': 18,
      '--text-2xl': 20,
      '--text-3xl': 24,
      '--text-4xl': 28,
      '--text-5xl': 32,
      '--text-6xl': 36,
    });
    expect(Math.min(...Object.values(scale))).toBeGreaterThanOrEqual(11);
    expect(css).not.toMatch(/--text-(?:3xs|base)\b/);
  });

  it('derives text, leading and icon tokens from --font-scale', () => {
    const css = fs.readFileSync(TYPOGRAPHY_CSS, 'utf8');
    expect(css).toMatch(/--font-scale:\s*1;/);
    const declarations = [...css.matchAll(/(--(?:text|icon|leading)-[a-z0-9]+):\s*([^;]+);/g)];
    expect(declarations.length).toBeGreaterThan(0);
    for (const [, name, value] of declarations) {
      if (name === '--leading-none' || name === '--leading-metric' || name === '--leading-title'
        || name === '--leading-tight' || name === '--leading-snug' || name === '--leading-normal'
        || name === '--leading-relaxed' || name === '--leading-loose') continue;
      expect(value, name).toContain('var(--font-scale)');
    }
  });

  it('derives shared control boxes from --font-scale', () => {
    const shell = fs.readFileSync(SHELL_CSS, 'utf8');
    const index = fs.readFileSync(INDEX_CSS, 'utf8');
    expect(shell).toMatch(/--control-h-sm:\s*calc\(30px \* var\(--font-scale\)\);/);
    expect(shell).toMatch(/--control-h-md:\s*calc\(36px \* var\(--font-scale\)\);/);
    expect(shell).toMatch(/--shell-control-radius:\s*calc\(9px \* var\(--font-scale\)\);/);
    const segToggle = shell.match(/\.seg-toggle\s*\{[^}]*\}/)?.[0] ?? '';
    expect(segToggle).toContain('var(--font-scale)');
    // 4px padding + 26px segment + 4px padding + 1px borders = the same 36px
    // standard tier as .input/.btn; the inset is the visible gap around the
    // selected pill's 1px inset ring.
    expect(segToggle).toMatch(/padding:\s*calc\(4px \* var\(--font-scale\)\)/);
    expect(segToggle).toMatch(/border-radius:\s*calc\(11px \* var\(--font-scale\)\)/);
    const segButton = shell.match(/\.seg-toggle button\s*\{[^}]*\}/)?.[0] ?? '';
    expect(segButton).toMatch(/min-height:\s*calc\(26px \* var\(--font-scale\)\)/);
    expect(segButton).toMatch(/border-radius:\s*calc\(6px \* var\(--font-scale\)\)/);
    expect(index).toMatch(/\.chip--toolbar\s*\{[^}]*min-height:\s*var\(--control-h-md\)/s);
    expect(index).toMatch(/\.chip--lg\s*\{[^}]*min-height:\s*var\(--control-h-sm\)/s);
    expect(index).toMatch(/\.switch\s*\{[^}]*height:\s*var\(--control-h-sm\)/s);
    expect(index).toMatch(/\.switch::before\s*\{[^}]*width:\s*calc\(24px \* var\(--font-scale\)\)/s);
  });

  it('scales the rail, sidebar and section menu geometry from --font-scale', () => {
    const shell = fs.readFileSync(SHELL_CSS, 'utf8');
    const index = fs.readFileSync(INDEX_CSS, 'utf8');
    for (const token of [
      '--shell-rail-width: calc(80px * var(--font-scale));',
      '--shell-rail-glyph-width: calc(68px * var(--font-scale));',
      '--shell-rail-panel-width: calc(196px * var(--font-scale));',
      '--shell-sidebar-narrow: calc(236px * var(--font-scale));',
      '--shell-sidebar-compact: calc(68px * var(--font-scale));',
      '--shell-nav-inset: calc(10px * var(--font-scale));',
      '--nav-row-min-h: calc(40px * var(--font-scale));',
      '--nav-row-pad-y: calc(8px * var(--font-scale));',
      '--nav-row-gap: calc(10px * var(--font-scale));',
      '--nav-row-dense-min-h: calc(32px * var(--font-scale));',
      '--nav-row-dense-pad-y: calc(4px * var(--font-scale));',
    ]) {
      expect(shell).toContain(token);
    }
    expect(shell).toMatch(/\n\.rail-btn\s*\{[^}]*--rail-tile:\s*calc\(56px \* var\(--font-scale\)\)/s);
    expect(shell).toMatch(/\n\.rail-btn\s*\{[^}]*height:\s*calc\(48px \* var\(--font-scale\)\)/s);
    expect(shell).toMatch(/\.rail-btn\.has-caption\s*\{[^}]*--rail-tile:\s*calc\(64px \* var\(--font-scale\)\)/s);
    expect(shell).toMatch(/\.rail-btn\.has-caption\s*\{[^}]*height:\s*calc\(56px \* var\(--font-scale\)\)/s);
    expect(shell).toMatch(/\.sidebar-search\s*\{[^}]*flex:\s*0 0 calc\(40px \* var\(--font-scale\)\)/s);
    expect(shell).toMatch(/\n\.nav-item\s*\{[^}]*gap:\s*var\(--nav-row-gap\)[^}]*min-height:\s*var\(--nav-row-min-h\)[^}]*padding:\s*var\(--nav-row-pad-y\) var\(--shell-nav-inset\)/s);
    expect(index).toMatch(/\.page-subnav\s*\{[^}]*width:\s*calc\(196px \* var\(--font-scale\)\)/s);
    expect(index).toMatch(/\.page-subnav \.nav-item\s*\{[^}]*min-height:\s*var\(--nav-row-min-h\)[^}]*padding:\s*var\(--nav-row-pad-y\) var\(--shell-nav-inset\)/s);
  });

  it('aligns typography and line boxes across the three menu levels', () => {
    const shell = fs.readFileSync(SHELL_CSS, 'utf8');
    const index = fs.readFileSync(INDEX_CSS, 'utf8');
    expect(shell).toMatch(/\.rail-btn-label\s*\{[^}]*font-size:\s*var\(--text-xs\)[^}]*line-height:\s*var\(--leading-16\)/s);
    expect(shell).toMatch(/\.rail-btn\.has-caption\s*\{[^}]*gap:\s*calc\(4px \* var\(--font-scale\)\)/s);
    expect(shell).toMatch(/\.panel-heading\s*\{[^}]*font-size:\s*var\(--text-xs\)[^}]*line-height:\s*var\(--leading-16\)/s);
    expect(shell).toMatch(/\.app-navpanel > \.panel-heading\s*\{[^}]*padding-inline:\s*calc\(var\(--shell-nav-inset\) \* 2\)/s);
    expect(shell).toMatch(/\.nav-item\s*\{[^}]*font-size:\s*var\(--text-md\)[^}]*line-height:\s*var\(--leading-22\)/s);
    expect(shell).toMatch(/\.nav-group\s*\{[^}]*gap:\s*calc\(2px \* var\(--font-scale\)\)/s);
    expect(shell).toMatch(/\.sidebar-search\s*\{[^}]*font-size:\s*var\(--text-md\)[^}]*line-height:\s*var\(--leading-22\)/s);
    expect(index).toMatch(/\.page-subnav\s*\{[^}]*padding:\s*calc\(16px \* var\(--font-scale\)\) var\(--shell-nav-inset\)/s);
    expect(index).toMatch(/\.page-subnav \.nav-item\s*\{[^}]*font-size:\s*var\(--text-md\)[^}]*line-height:\s*var\(--leading-22\)/s);
  });

  it('requires standard-tier chip filters on rows shared with fields', () => {
    const modelsPage = fs.readFileSync(path.resolve(SRC_ROOT, 'pages/ModelsPage.tsx'), 'utf8');
    const marketShared = fs.readFileSync(path.resolve(SRC_ROOT, 'pages/model-market/shared.tsx'), 'utf8');
    const sessionsFilter = fs.readFileSync(path.resolve(SRC_ROOT, 'pages/sessions/components/SessionsFilterBar.tsx'), 'utf8');
    expect(modelsPage).not.toContain('size="lg"');
    expect(modelsPage.match(/size="toolbar"/g)).toHaveLength(4);
    expect(marketShared).toMatch(/<Chip\r?\n\s+size="toolbar"/);
    expect(marketShared).toContain('<span className="chip chip--toolbar"');
    expect(sessionsFilter).toContain("aria-label={t('overview.rangeLabel')}");
    expect(sessionsFilter).not.toContain('<Chip');
  });
});
