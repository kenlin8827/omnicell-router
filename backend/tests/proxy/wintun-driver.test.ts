import { afterEach, describe, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import {
  WINTUN_URL,
  WINTUN_VERSION,
  findWintunDll,
  installWintunDriver,
  setWintunDownloadForTests,
} from '../../src/egress-proxy/wintun-driver.js';

describe('wintun driver installer', () => {
  afterEach(() => {
    setWintunDownloadForTests(undefined);
  });

  test('installs the host-architecture wintun.dll beside the core executable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-wintun-inst-'));
    try {
      const binary = path.join(dir, 'mihomo.exe');
      fs.writeFileSync(binary, 'MZ');
      const archive = zipSync({
        'wintun/bin/amd64/wintun.dll': Buffer.from('DLL-AMD64'),
        'wintun/bin/x86/wintun.dll': Buffer.from('DLL-X86'),
      });
      const digest = crypto.createHash('sha256').update(archive).digest('hex');
      let requested = '';
      const fetchImpl = (async (url: string | URL) => {
        requested = String(url);
        return new Response(archive, { status: 200 });
      }) as typeof fetch;
      setWintunDownloadForTests({
        fetchImpl,
        sha256: digest,
        dllSha256: crypto.createHash('sha256').update('DLL-AMD64').digest('hex'),
      });
      const result = await installWintunDriver({
        binaryPath: binary,
        platform: 'win32',
        arch: 'x64',
      });
      expect(result.ok).toBe(true);
      expect(result.path).toBe(path.join(dir, 'wintun.dll'));
      expect(result.version).toBe(WINTUN_VERSION);
      expect(result.verified).toBe(true);
      expect(requested).toBe(WINTUN_URL);
      expect(fs.readFileSync(path.join(dir, 'wintun.dll'), 'utf8')).toBe('DLL-AMD64');
      expect(fs.existsSync(path.join(dir, 'wintun.dll.sha256'))).toBe(true);
      expect(fs.existsSync(`${path.join(dir, 'wintun.dll')}.part`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a checksum mismatch leaves no wintun.dll behind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-wintun-bad-'));
    try {
      const binary = path.join(dir, 'mihomo.exe');
      const archive = zipSync({ 'wintun/bin/amd64/wintun.dll': Buffer.from('DLL') });
      setWintunDownloadForTests({
        fetchImpl: (async () => new Response(archive, { status: 200 })) as typeof fetch,
        sha256: '0'.repeat(64),
      });
      const result = await installWintunDriver({ binaryPath: binary, platform: 'win32', arch: 'x64' });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('checksum-failed');
      expect(fs.existsSync(path.join(dir, 'wintun.dll'))).toBe(false);
      expect(fs.existsSync(`${path.join(dir, 'wintun.dll')}.part`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses non-Windows platforms and architectures with no Wintun build', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-wintun-unsup-'));
    try {
      const binary = path.join(dir, 'mihomo.exe');
      const fetchImpl = (async () => {
        throw new Error('must not fetch');
      }) as typeof fetch;
      expect(await installWintunDriver({ binaryPath: binary, platform: 'linux', arch: 'x64', fetchImpl }))
        .toMatchObject({ ok: false, code: 'unsupported-platform' });
      expect(await installWintunDriver({ binaryPath: binary, platform: 'win32', arch: 'mips64', fetchImpl }))
        .toMatchObject({ ok: false, code: 'unsupported-arch' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('findWintunDll prefers the copy beside the core executable', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-wintun-find-'));
    try {
      const binary = path.join(dir, 'mihomo.exe');
      const env = { PATH: '', SystemRoot: path.join(dir, 'no-such-root') };
      expect(findWintunDll(binary, env)).toBeNull();
      fs.writeFileSync(path.join(dir, 'wintun.dll'), 'DLL');
      expect(findWintunDll(binary, env)).toBeNull();
      const digest = crypto.createHash('sha256').update('DLL').digest('hex');
      fs.writeFileSync(path.join(dir, 'wintun.dll.sha256'), `${digest}\n`);
      expect(findWintunDll(binary, env)).toBeNull();
      setWintunDownloadForTests({ dllSha256: digest });
      expect(findWintunDll(binary, env)).toBe(path.join(dir, 'wintun.dll'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('findWintunDll rejects a System32 copy that does not match the pinned digest', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-wintun-sys-'));
    try {
      const binary = path.join(dir, 'mihomo.exe');
      const systemDir = path.join(dir, 'Windows', 'System32');
      fs.mkdirSync(systemDir, { recursive: true });
      fs.writeFileSync(path.join(systemDir, 'wintun.dll'), 'FORGED');
      const env = { PATH: '', SystemRoot: path.join(dir, 'Windows') };
      expect(findWintunDll(binary, env)).toBeNull();
      setWintunDownloadForTests({
        dllSha256: crypto.createHash('sha256').update('FORGED').digest('hex'),
      });
      expect(findWintunDll(binary, env)).toBe(path.join(systemDir, 'wintun.dll'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
