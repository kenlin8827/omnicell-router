/**
 * Bounded lease around the core's debug log level, used to capture DNS lookup
 * lines (ADR-0022). The generated config keeps `log-level: warning`; viewing
 * the DNS log source raises the live core to `debug` via PATCH /configs and
 * restores `warning` when the console leaves, when the lease expires, or when
 * the sidecar stops/restarts the core. Nothing is persisted: a restart always
 * boots at the configured level.
 */
import type { MihomoClient } from './mihomo-client.js';
import { clearMihomoDnsLogs } from './mihomo-logs.js';

/** The console polls every 2 s while the DNS source is visible; a silent tab
 *  or a dropped connection lets the lease expire back to `warning`. */
export const MIHOMO_DNS_CAPTURE_TTL_MS = 10_000;

export interface MihomoDnsCaptureState {
  active: boolean;
  expiresAt: number | null;
}

let active = false;
let expiresAt: number | null = null;
let client: MihomoClient | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let infoLeaseCount = 0;
let infoLeaseClient: MihomoClient | null = null;
let infoLeaseInflight: Promise<void> | null = null;
let leaseGeneration = 0;

function desiredLogLevel(): 'debug' | 'info' | 'warning' {
  if (active) return 'debug';
  if (infoLeaseCount > 0) return 'info';
  return 'warning';
}

function clearTimer(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

function armTimer(): void {
  clearTimer();
  if (!active || expiresAt == null) return;
  timer = setTimeout(() => {
    timer = null;
    void stopMihomoDnsCapture();
  }, Math.max(0, expiresAt - Date.now()));
  timer.unref?.();
}

export function mihomoDnsCaptureState(): MihomoDnsCaptureState {
  return { active, expiresAt: active ? expiresAt : null };
}

/** Raise the core to debug and open a fresh DNS ring. Repeating while active
 *  only extends the lease; it never clears lines the console is reading. */
export async function startMihomoDnsCapture(next: MihomoClient): Promise<MihomoDnsCaptureState> {
  if (active) {
    expiresAt = Date.now() + MIHOMO_DNS_CAPTURE_TTL_MS;
    armTimer();
    return mihomoDnsCaptureState();
  }
  await next.setLogLevel('debug');
  clearMihomoDnsLogs();
  active = true;
  client = next;
  expiresAt = Date.now() + MIHOMO_DNS_CAPTURE_TTL_MS;
  armTimer();
  return mihomoDnsCaptureState();
}

/** Extend the lease from an active poll; a no-op when capture is already off. */
export function renewMihomoDnsCapture(): MihomoDnsCaptureState {
  if (!active) return mihomoDnsCaptureState();
  expiresAt = Date.now() + MIHOMO_DNS_CAPTURE_TTL_MS;
  armTimer();
  return mihomoDnsCaptureState();
}

/** End the lease and restore `warning`. Controller failure is swallowed: the
 *  lease is already cleared locally, and an unreachable core has no level to reset.
 *  The DNS ring belongs to the capture session, so ending it also drops the lines. */
export async function stopMihomoDnsCapture(): Promise<MihomoDnsCaptureState> {
  clearTimer();
  const wasActive = active;
  const owner = client;
  active = false;
  expiresAt = null;
  client = null;
  clearMihomoDnsLogs();
  if (wasActive && owner) {
    try {
      await owner.setLogLevel(desiredLogLevel());
    } catch {
      // best effort
    }
  }
  return mihomoDnsCaptureState();
}

/**
 * Acquire a reference-counted `info` log-level lease (used by rule probe to
 * capture `match ... using ...` lines without disturbing DNS `debug` capture).
 * Best-effort: controller failures are swallowed so probes can still rely on
 * `/connections`. Returns an idempotent release function.
 */
export async function acquireMihomoInfoLogLease(next: MihomoClient): Promise<() => Promise<void>> {
  const gen = leaseGeneration;
  infoLeaseCount += 1;
  infoLeaseClient = next;
  if (!active && infoLeaseCount === 1) {
    const task = (async () => {
      try {
        await next.setLogLevel('info');
      } catch {
        // best effort
      }
      if (gen === leaseGeneration) {
        const wanted = desiredLogLevel();
        if (wanted !== 'info') {
          try {
            await next.setLogLevel(wanted);
          } catch {
            // best effort
          }
        }
      }
    })();
    infoLeaseInflight = task;
    try {
      await task;
    } finally {
      if (infoLeaseInflight === task) infoLeaseInflight = null;
    }
  } else if (infoLeaseInflight) {
    await infoLeaseInflight;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (gen !== leaseGeneration) return;
    infoLeaseCount = Math.max(0, infoLeaseCount - 1);
    if (infoLeaseCount === 0) {
      const owner = infoLeaseClient ?? next;
      infoLeaseClient = null;
      if (!active) {
        try {
          await owner.setLogLevel(desiredLogLevel());
        } catch {
          // best effort
        }
      }
    }
  };
}

/** A config reload resets the live core's log level to the generated config's
 *  `warning`; restore the active lease's desired level (`debug` or `info`), or
 *  drop the DNS lease so the console's next poll starts a fresh capture. */
export async function reapplyMihomoDnsCaptureLevel(next: MihomoClient): Promise<void> {
  const level = desiredLogLevel();
  if (level === 'warning') return;
  try {
    await next.setLogLevel(level);
  } catch {
    if (active) resetMihomoDnsCaptureState();
    return;
  }
  const after = desiredLogLevel();
  if (after !== level) {
    // A lease changed while the call was in flight; align with the new target.
    try {
      await next.setLogLevel(after);
    } catch {
      // best effort
    }
    return;
  }
  if (active) client = next;
  if (infoLeaseCount > 0) infoLeaseClient = next;
}

/** Drop all leases without a controller call — the core exited or is being
 *  restarted, so the next process boots at the config's `warning` level. */
export function resetMihomoDnsCaptureState(): void {
  leaseGeneration += 1;
  clearTimer();
  active = false;
  expiresAt = null;
  client = null;
  infoLeaseCount = 0;
  infoLeaseClient = null;
  infoLeaseInflight = null;
  clearMihomoDnsLogs();
}
