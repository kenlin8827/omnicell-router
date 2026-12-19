import { describe, expect, test } from 'bun:test';
import {
  appendMihomoCoreLog,
  clearMihomoCoreLogs,
  clearMihomoDnsLogs,
  mihomoCoreLogs,
  mihomoDnsLogs,
} from '../../src/egress-proxy/mihomo-logs.js';
import {
  mihomoDnsCaptureState,
  reapplyMihomoDnsCaptureLevel,
  renewMihomoDnsCapture,
  resetMihomoDnsCaptureState,
  startMihomoDnsCapture,
  stopMihomoDnsCapture,
} from '../../src/egress-proxy/mihomo-dns-capture.js';
import type { MihomoClient } from '../../src/egress-proxy/mihomo-client.js';

function fakeClient(levels: string[]): MihomoClient {
  return {
    setLogLevel: async (level: string) => {
      levels.push(level);
    },
  } as unknown as MihomoClient;
}

describe('mihomo DNS logs', () => {
  test('routes debug DNS lines to the DNS ring and drops other debug chatter', () => {
    clearMihomoCoreLogs();
    clearMihomoDnsLogs();
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS] resolve example.com AAAA from 127.0.0.1:5555"');
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS] cache hit example.com --> [1.2.3.4] A, expire at 2026-12-19 00:10:00"');
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS Server] Exchange example.com. A IN: ok"');
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[TCP] dial example.com:443"');
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=warning msg="DNS [0] config with invalid ecs: bad"');
    appendMihomoCoreLog('gateway', 'core process started (pid 1)');

    expect(mihomoCoreLogs().map((line) => line.text)).toEqual([
      'time="2026-12-19T00:00:00Z" level=warning msg="DNS [0] config with invalid ecs: bad"',
      'core process started (pid 1)',
    ]);
    expect(mihomoDnsLogs().map((line) => [line.level, line.text])).toEqual([
      ['debug', '[DNS] resolve example.com AAAA from 127.0.0.1:5555'],
      ['debug', '[DNS] cache hit example.com --> [1.2.3.4] A, expire at 2026-12-19 00:10:00'],
      ['debug', '[DNS Server] Exchange example.com. A IN: ok'],
      ['warning', 'DNS [0] config with invalid ecs: bad'],
    ]);
  });

  test('keeps the newest 1000 DNS lines', () => {
    clearMihomoDnsLogs();
    for (let i = 0; i < 1001; i += 1) {
      appendMihomoCoreLog('stdout', `time="2026-12-19T00:00:00Z" level=debug msg="[DNS] lookup ${i}"`);
    }
    const rows = mihomoDnsLogs();
    expect(rows).toHaveLength(1000);
    expect(rows[0].text).toBe('[DNS] lookup 1');
    expect(rows[999].text).toBe('[DNS] lookup 1000');
  });

  test('capture lease raises debug once, renews and restores warning on stop or reset', async () => {
    clearMihomoDnsLogs();
    resetMihomoDnsCaptureState();
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS] old line"');

    const levels: string[] = [];
    const client = fakeClient(levels);
    const started = await startMihomoDnsCapture(client);
    expect(started.active).toBe(true);
    expect(levels).toEqual(['debug']);
    // A new capture session begins with a fresh ring.
    expect(mihomoDnsLogs()).toEqual([]);

    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS] resolve example.com A from 127.0.0.1:1"');
    expect(mihomoDnsLogs()).toHaveLength(1);

    const firstExpiry = mihomoDnsCaptureState().expiresAt;
    await Bun.sleep(5);
    const renewed = renewMihomoDnsCapture();
    expect(renewed.active).toBe(true);
    expect(renewed.expiresAt).toBeGreaterThanOrEqual(firstExpiry ?? 0);
    expect(levels).toEqual(['debug']);

    // Repeating start while active only extends the lease and keeps lines.
    await startMihomoDnsCapture(fakeClient(levels));
    expect(levels).toEqual(['debug']);
    expect(mihomoDnsLogs()).toHaveLength(1);

    const stopped = await stopMihomoDnsCapture();
    expect(stopped).toEqual({ active: false, expiresAt: null });
    expect(levels).toEqual(['debug', 'warning']);
    // The ring belongs to the capture session and ends with it.
    expect(mihomoDnsLogs()).toEqual([]);

    // Reset drops the lease and the session's lines without touching the controller.
    await startMihomoDnsCapture(client);
    expect(levels).toEqual(['debug', 'warning', 'debug']);
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS] lookup in reset session"');
    expect(mihomoDnsLogs()).toHaveLength(1);
    resetMihomoDnsCaptureState();
    expect(mihomoDnsCaptureState()).toEqual({ active: false, expiresAt: null });
    expect(levels).toEqual(['debug', 'warning', 'debug']);
    expect(mihomoDnsLogs()).toEqual([]);
  });

  test('config reload restores debug for an active capture without clearing the ring', async () => {
    resetMihomoDnsCaptureState();
    const levels: string[] = [];
    await startMihomoDnsCapture(fakeClient(levels));
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS] resolve example.com A from 127.0.0.1:1"');

    const reloadedClient = fakeClient(levels);
    await reapplyMihomoDnsCaptureLevel(reloadedClient);
    expect(levels).toEqual(['debug', 'debug']);
    expect(mihomoDnsCaptureState().active).toBe(true);
    expect(mihomoDnsLogs()).toHaveLength(1);

    // The reloaded client owns the lease now, so stop restores warning on it.
    await stopMihomoDnsCapture();
    expect(levels).toEqual(['debug', 'debug', 'warning']);

    // Inactive capture is a no-op for reload.
    await reapplyMihomoDnsCaptureLevel(reloadedClient);
    expect(levels).toEqual(['debug', 'debug', 'warning']);
  });

  test('a failed reload reapply drops the lease so the console re-arms a fresh session', async () => {
    resetMihomoDnsCaptureState();
    const levels: string[] = [];
    await startMihomoDnsCapture(fakeClient(levels));
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS] before failed reapply"');

    const broken = { setLogLevel: async () => { throw new Error('controller down'); } } as unknown as MihomoClient;
    await reapplyMihomoDnsCaptureLevel(broken);
    expect(mihomoDnsCaptureState()).toEqual({ active: false, expiresAt: null });
    expect(mihomoDnsLogs()).toEqual([]);
  });
});
