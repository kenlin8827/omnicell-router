/**
 * GitHub API credential — a NEUTRAL integration secret, not a local-model
 * setting (ADR-0037 §GitHub token).
 *
 * One bearer token raises the GitHub REST ceiling from 60 to 5000 req/h for
 * EVERY reader: engine release lookups, the plugin market, the harness skill
 * and host resolvers, and the proxy core download probe. The token is therefore
 * owned by an integration module, NOT by `local/settings.ts` — the reader set
 * spans four subsystems, none of which is "local models".
 *
 * STORAGE: `<ocrHome>/github.json`, a small file whose only secret is the
 * token. It is read on EVERY use, so a rotation through the console applies to
 * the next request with no gateway restart. The console endpoint returns only
 * a presence flag, the effective source and a masked hint (`••••` + last 4) —
 * the clear token never leaves this module.
 *
 * RESOLUTION CHAIN: console setting → `GITHUB_TOKEN` env → anonymous. The
 * setting outranks the env so an operator can rotate a leaked env token from
 * the console without a restart. Anonymous calls are capped at 60 req/h/IP.
 *
 * LEGACY: the token used to live at `githubToken` in `local-settings.json`.
 * `readGithubTokenSetting` still falls back to that key so an existing install
 * does not lose its token on upgrade; the console write path clears the legacy
 * key on the first save, migrating it into this file in place.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../cli/paths.js';

/** The neutral credential store, deliberately NOT local-settings.json. */
export function githubTokenFile(): string {
  return path.join(getOcrHomeDir(), 'github.json');
}

/** Legacy pre-migration location (read-only fallback, cleared on first save). */
function legacySettingsFile(): string {
  return path.join(getOcrHomeDir(), 'local-settings.json');
}

function parseObject(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* absent / unreadable / malformed — treat as no stored value */
  }
  return undefined;
}

/** The console-stored token, or undefined when none is set. */
export function readGithubTokenSetting(): string | undefined {
  const neutral = parseObject(githubTokenFile())?.token;
  if (typeof neutral === 'string' && neutral.trim()) return neutral.trim();
  // Legacy fallback: a pre-migration install still has the token in
  // local-settings.json. Read it so the upgrade is transparent; the console
  // PUT path removes it on first write (see clearLegacyGithubToken).
  const legacy = parseObject(legacySettingsFile())?.githubToken;
  if (typeof legacy === 'string' && legacy.trim()) return legacy.trim();
  return undefined;
}

/** Persist (or clear) the console token in the neutral file. */
export function writeGithubTokenSetting(token: string | undefined): void {
  const file = githubTokenFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (token && token.trim()) {
    fs.writeFileSync(file, `${JSON.stringify({ token: token.trim() }, null, 2)}\n`, 'utf8');
  } else {
    try {
      fs.unlinkSync(file);
    } catch {
      /* already absent */
    }
  }
  // Migration: once an operator touches the setting, drop the old key so
  // there is exactly ONE live source of the token going forward.
  clearLegacyGithubToken();
}

function clearLegacyGithubToken(): void {
  const file = legacySettingsFile();
  const parsed = parseObject(file);
  if (!parsed || !('githubToken' in parsed)) return;
  delete parsed.githubToken;
  try {
    fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  } catch {
    /* best-effort migration — the neutral file already holds the truth */
  }
}

export type GithubTokenSource = 'setting' | 'env' | 'none';

/** Effective token for every GitHub API reader. Read at use time. */
export function resolveGithubToken(): { token: string; source: GithubTokenSource } {
  const stored = readGithubTokenSetting();
  if (stored) return { token: stored, source: 'setting' };
  const env = process.env.GITHUB_TOKEN?.trim();
  if (env) return { token: env, source: 'env' };
  return { token: '', source: 'none' };
}

/** Display-safe view for the console — never exposes the clear token. */
export function githubTokenView(): {
  githubTokenSet: boolean;
  githubTokenSource: GithubTokenSource;
  githubTokenHint: string;
} {
  const resolved = resolveGithubToken();
  return {
    githubTokenSet: resolved.source !== 'none',
    githubTokenSource: resolved.source,
    githubTokenHint: resolved.token ? `••••${resolved.token.slice(-4)}` : '',
  };
}
