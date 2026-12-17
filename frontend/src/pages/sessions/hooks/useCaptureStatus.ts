import { useEffect, useState } from 'react';
import { api } from '../../../lib/api';

/**
 * Whether the capture archive feature is enabled. Asked once at mount — the
 * capture-jump action only renders when it is on; toggling capture mid-session
 * just needs a refresh. Best-effort: a failed probe reads as off.
 */
export function useCaptureStatus(): boolean {
  const [captureOn, setCaptureOn] = useState(false);
  useEffect(() => {
    let alive = true;
    api
      .getCaptureStatus()
      .then((st) => {
        if (alive) setCaptureOn(Boolean(st?.enabled));
      })
      .catch(() => {
        if (alive) setCaptureOn(false);
      });
    return () => {
      alive = false;
    };
  }, []);
  return captureOn;
}
