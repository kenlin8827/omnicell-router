/**
 * The model market's HuggingFace mirror: the ONE stored `hfEndpoint` setting
 * behind the market's mirror picker (and the local-settings page). Mirrors the
 * `useLocalModelEgress` contract:
 *
 * - the saved setting is READ before the switch paints (`known` false until
 *   then — a failed read must not claim a mirror the backend never stored);
 * - a pick SAVES immediately and rolls back on a failed PUT (the switch never
 *   claims a mirror the backend did not accept);
 * - operator-added presets ride along so the picker offers the same rows the
 *   local-settings page lists.
 */
import { useCallback, useEffect, useState } from 'react';
import { api, type HfMirrorPreset, type LocalSettingSource } from './api';

export interface LocalModelMirrorState {
  /** The effective mirror URL; meaningful only once `known`. */
  endpoint: string;
  /** Where the effective mirror came from (setting / env / default). */
  source: LocalSettingSource | null;
  /** Operator-added preset rows (picker data only). */
  presets: HfMirrorPreset[];
  /** The saved setting has been read from the backend. */
  known: boolean;
  /** A PUT is in flight; the picker is disabled while it runs. */
  busy: boolean;
  /** Persist a new mirror; resolves after the PUT settles (saved or rolled back). */
  change: (url: string) => Promise<void>;
  /** Re-read the backend setting. */
  reload: () => Promise<void>;
}

export function useLocalModelMirror(): LocalModelMirrorState {
  const [endpoint, setEndpoint] = useState('');
  const [source, setSource] = useState<LocalSettingSource | null>(null);
  const [presets, setPresets] = useState<HfMirrorPreset[]>([]);
  const [known, setKnown] = useState(false);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const settings = await api.getLocalModelSettings();
      // An empty endpoint is an older/broken answer, not a pick — keep
      // `known` false so the picker renders as unresolved instead.
      if (typeof settings.hfEndpoint !== 'string' || settings.hfEndpoint === '') return;
      setEndpoint(settings.hfEndpoint);
      setSource(settings.hfEndpointSource ?? null);
      setPresets(Array.isArray(settings.hfEndpointPresets) ? settings.hfEndpointPresets : []);
      setKnown(true);
    } catch {
      // The mirror is UNKNOWN, not the default: keep `known` false.
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  const change = useCallback(async (next: string) => {
    if (!next || next === endpoint) return;
    const previous = endpoint;
    const previousSource = source;
    setEndpoint(next);
    setSource('setting');
    setKnown(true);
    setBusy(true);
    try {
      await api.updateLocalModelSettings({ hfEndpoint: next });
    } catch (err) {
      setEndpoint(previous);
      setSource(previousSource);
      throw err;
    } finally {
      setBusy(false);
    }
    // The save is the truth; a failed re-read must not repaint the old mirror.
    void reload();
  }, [endpoint, source, reload]);

  return { endpoint, source, presets, known, busy, change, reload };
}
