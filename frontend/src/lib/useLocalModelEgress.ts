/**
 * The local-model plane's egress (ADR-0022 / ADR-0043 §egress): `direct` or the
 * operator's outbound proxy, ONE stored setting behind EVERY egress switch the
 * console renders — the model market, the engines page, the local-settings
 * page. The backend owns the truth; this hook mirrors it with the ONE contract
 * every page used to re-implement:
 *
 * - the saved egress is READ before the switch paints (`known` false until then —
 *   a failed read must not repaint a saved `proxy` as `direct`);
 * - a pick SAVES immediately and rolls back on a failed PUT (the switch never
 *   claims an egress the backend did not accept);
 * - `proxyEndpointConfigured` rides along so a `proxy` pick that cannot dial is
 *   warned inline before the first read fails.
 *
 * The name spells the plane because `lib/` carries no plane context; the
 * backend's terse `resolveLocalEgress` gets its scope from living in
 * `src/local/` — the same rule that lets `pages/proxy/IngressPage` drop the
 * parent segment while a flat page keeps it.
 */
import { useCallback, useEffect, useState } from 'react';
import { api, type LocalEgress } from './api';

export interface LocalModelEgressState {
  /** The mirrored egress; meaningful only once `known`. */
  egress: LocalEgress;
  /** The saved egress has been read from the backend. */
  known: boolean;
  /** A PUT is in flight; segments are disabled while it runs. */
  busy: boolean;
  /** With `egress: 'proxy'`: a usable endpoint exists (warn when false). */
  proxyConfigured: boolean;
  /** Persist a new egress; resolves after the PUT settles (saved or rolled back). */
  change: (next: LocalEgress) => Promise<void>;
  /** Re-read the backend setting. */
  reload: () => Promise<void>;
}

export function useLocalModelEgress(): LocalModelEgressState {
  const [egress, setEgress] = useState<LocalEgress>('direct');
  const [known, setKnown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [proxyConfigured, setProxyConfigured] = useState(true);

  const reload = useCallback(async () => {
    try {
      const settings = await api.getLocalModelSettings();
      // A response with no `egress` field is an older gateway, not a `direct`
      // pick: treat it as UNKNOWN so the switch cannot claim an egress the backend
      // never stored.
      if (settings.egress !== 'proxy' && settings.egress !== 'direct') return;
      setEgress(settings.egress);
      setProxyConfigured(settings.proxyEndpointConfigured === true);
      setKnown(true);
    } catch {
      // The setting is UNKNOWN, not `direct`. Painting the default here is how a
      // saved `proxy` looked "not remembered" after a reload: the read failed,
      // the switch fell back to direct, and the operator saw their pick revert.
      // Keep `known` false so the switch renders as unresolved instead.
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  const change = useCallback(async (next: LocalEgress) => {
    if (next === egress) return;
    const previous = egress;
    setEgress(next);
    setKnown(true);
    setBusy(true);
    try {
      await api.updateLocalModelSettings({ egress: next });
    } catch (err) {
      setEgress(previous);
      throw err;
    } finally {
      setBusy(false);
    }
    // The save is the truth; a failed re-read must not repaint the old segment.
    void reload();
  }, [egress, reload]);

  return { egress, known, busy, proxyConfigured, change, reload };
}
