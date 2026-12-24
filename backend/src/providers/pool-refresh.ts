/**
 * Pool-refresh hook — the back-channel that lets background producers
 * (catalog auto-pull sweep) trigger the same hot pool sync the console
 * mutation seams run, WITHOUT importing the registry/boot builder into the
 * catalog layer (import-cycle break; the catalog must stay registry-agnostic).
 *
 * Set once at boot (`index.ts`) via `setPoolRefreshHook`; background sweeps
 * call `requestPoolRefresh()` after a mutation. The fire-and-forget path stays
 * fail-open. `runPoolRefresh()` is the awaitable path: catalog fact drift uses
 * it and retries when the rebuild fails.
 */
type PoolRefreshFn = () => Promise<unknown>;

let hook: PoolRefreshFn | undefined;

export function setPoolRefreshHook(fn: PoolRefreshFn | undefined): void {
  hook = fn;
}

export function poolRefreshHookReady(): boolean {
  return hook !== undefined;
}

/** Awaitable rebuild. Rejects when the hook is missing or the rebuild fails. */
export async function runPoolRefresh(): Promise<void> {
  if (!hook) throw new Error('pool refresh hook is not installed');
  await hook();
}

export function requestPoolRefresh(): void {
  if (!hook) return;
  void runPoolRefresh().catch((err) => {
    console.warn(`[pool] background resync failed (registry may drift until next sync): ${(err as Error).message}`);
  });
}
