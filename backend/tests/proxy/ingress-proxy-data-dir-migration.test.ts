import '../helpers/sandbox-home.js';
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { getSharedDataRootDir } from '../../src/cli/paths.js';
import { resolveCaDir, caCertPath, describeCa } from '../../src/ingress-proxy/ca.js';
import {
  INGRESS_PROXY_DATA_DIR,
  LEGACY_PROXY_DATA_DIR,
  migrateIngressProxyDataDir,
} from '../../src/ingress-proxy/data-dir.js';

/**
 * The pre-rename state directory (`forward-proxy/`) moves to `ingress-proxy/`.
 *
 * Two properties a botched migration breaks silently:
 *
 *  1. the CA's IDENTITY survives — an OS trust store pins the certificate's
 *     fingerprint, not its path, so the PEM bytes must be COPIED, never
 *     re-minted. Re-minting would leave every client on
 *     `CERT_SIGNATURE_FAILURE` with no obvious cause;
 *  2. the traffic archive survives — losing the operator's access log to a
 *     rename is data loss, so the migration is a same-filesystem `renameSync`
 *     and a FAILED rename keeps the old directory serving.
 *
 * ISOLATION: the cases below create and destroy the real directory names under
 * a private temp HOME, never the suite-wide sandbox root — two files running in
 * parallel would otherwise fight over `<ocrHome>/ingress-proxy`.
 */

const SHARED = getSharedDataRootDir();
const CA_FILES = ['ca.pem', 'ca-key.pem', 'leaf-key.pem'] as const;

function writeFakeCa(dir: string, marker: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of CA_FILES) fs.writeFileSync(path.join(dir, name), `${marker}:${name}\n`, 'utf8');
}

const fingerprintOf = (dir: string): string =>
  crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'ca.pem'))).digest('hex');

/** A private HOME per case, so the migration never touches shared state. */
let home: string;
let prevOcrHome: string | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-ingress-datadir-'));
  prevOcrHome = process.env.OCR_HOME;
  process.env.OCR_HOME = home;
  delete process.env.OCR_CA_DIR;
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  if (prevOcrHome === undefined) delete process.env.OCR_HOME;
  else process.env.OCR_HOME = prevOcrHome;
  delete process.env.OCR_CA_DIR;
});

describe('pre-rename data directory migration', () => {
  it('renames the directory once and keeps the archive inside it', () => {
    const legacy = path.join(home, LEGACY_PROXY_DATA_DIR);
    fs.mkdirSync(path.join(legacy, 'access-log'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'access-log', 'access-log-20260101.jsonl'), '{"id":"e1"}\n', 'utf8');
    fs.writeFileSync(path.join(legacy, 'system-proxy.json'), '{"owner":"forward"}', 'utf8');

    const first = migrateIngressProxyDataDir();
    expect(first.migrated).toBe(true);
    expect(first.dir).toBe(path.join(home, INGRESS_PROXY_DATA_DIR));
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.readFileSync(path.join(first.dir, 'access-log', 'access-log-20260101.jsonl'), 'utf8')).toContain('e1');
    expect(fs.readFileSync(path.join(first.dir, 'system-proxy.json'), 'utf8')).toContain('forward');

    // Second boot: nothing left to move, and the answer stays the new path.
    const second = migrateIngressProxyDataDir();
    expect(second.migrated).toBe(false);
    expect(second.dir).toBe(path.join(home, INGRESS_PROXY_DATA_DIR));
  });

  it('never moves over a directory the new code already wrote', () => {
    writeFakeCa(path.join(home, LEGACY_PROXY_DATA_DIR), 'legacy');
    fs.mkdirSync(path.join(home, INGRESS_PROXY_DATA_DIR), { recursive: true });
    fs.writeFileSync(path.join(home, INGRESS_PROXY_DATA_DIR, 'system-proxy.json'), '{"owner":"clash"}', 'utf8');

    const result = migrateIngressProxyDataDir();
    expect(result.migrated).toBe(false);
    // The legacy copy stays put rather than being silently merged or dropped.
    expect(fs.existsSync(path.join(home, LEGACY_PROXY_DATA_DIR))).toBe(true);
    expect(fs.readFileSync(path.join(home, INGRESS_PROXY_DATA_DIR, 'system-proxy.json'), 'utf8')).toContain('clash');
  });

  it("adopts the shared root's pre-rename CA instead of minting a new one", () => {
    // The shared root is the machine-wide location; its OLD spelling is what an
    // install upgraded in place has on disk. Clean first: adoption only runs
    // when the target holds no CA.
    const target = path.join(SHARED, INGRESS_PROXY_DATA_DIR);
    const sharedLegacy = path.join(SHARED, LEGACY_PROXY_DATA_DIR);
    fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(sharedLegacy, { recursive: true, force: true });
    writeFakeCa(sharedLegacy, 'legacy-root');
    const before = fingerprintOf(sharedLegacy);

    // resolveCaDir() runs the adoption on its way to the directory.
    const dir = resolveCaDir();
    expect(dir).toBe(target);
    // Bytes are COPIED: the trust-store fingerprint the operator already
    // imported must keep matching.
    expect(fingerprintOf(dir)).toBe(before);
    expect(fs.readFileSync(caCertPath(), 'utf8')).toContain('legacy-root:ca.pem');

    fs.rmSync(sharedLegacy, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  });

  it('leaves a fresh install minting into the new directory', () => {
    const target = path.join(SHARED, INGRESS_PROXY_DATA_DIR);
    fs.rmSync(target, { recursive: true, force: true });
    const dir = resolveCaDir();
    expect(dir).toBe(target);
    // describeCa() mints on demand, so the files exist only after this call.
    const meta = describeCa();
    expect(meta.path).toBe(path.join(dir, 'ca.pem'));
    expect(fs.existsSync(path.join(dir, 'ca.pem'))).toBe(true);
    fs.rmSync(target, { recursive: true, force: true });
  });

  it('prefers the shared root over the per-home legacy copy when both exist', () => {
    const target = path.join(SHARED, INGRESS_PROXY_DATA_DIR);
    const sharedLegacy = path.join(SHARED, LEGACY_PROXY_DATA_DIR);
    fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(sharedLegacy, { recursive: true, force: true });
    writeFakeCa(sharedLegacy, 'shared');
    writeFakeCa(path.join(home, LEGACY_PROXY_DATA_DIR), 'per-home');

    const dir = resolveCaDir();
    expect(fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8')).toContain('shared:ca.pem');

    fs.rmSync(sharedLegacy, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  });
});
