import React from 'react';
import { RefreshCw } from 'lucide-react';
import { Switch } from './Switch';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * Auto-refresh toggle and its manual refresh action as ONE framed compound
 * control: the toggle zone leads and the refresh button sits behind a hairline
 * divider inside the same border (the selector-then-action shape of
 * `ActionSegGroup`). The toggle applies immediately, so it stays a plain
 * switch rather than a segmented pick — pairing it with the refresh button
 * keeps the two ways of refreshing one list from reading as an unrelated label
 * floating beside a button.
 *
 * `size` follows the control-height tiers: 'sm' (30px) sits in card headers
 * beside `.btn-sm`, 'md' (36px) sits in page intro actions beside `.input` /
 * Combobox. Both zones share the same type step so the compound reads as a
 * single control. Labels are caller-supplied i18n strings.
 */
export const RefreshControl: React.FC<{
  autoRefresh: boolean;
  onAutoRefreshChange: (checked: boolean) => void;
  autoLabel: string;
  /** Tooltip explaining the poll cadence and pause rule. */
  autoHint?: string;
  refreshLabel: string;
  onRefresh: () => void;
  loading?: boolean;
  size?: 'sm' | 'md';
}> = ({
  autoRefresh, onAutoRefreshChange, autoLabel, autoHint,
  refreshLabel, onRefresh, loading, size = 'sm',
}) => (
  <div className={`refresh-control refresh-control--${size}`}>
    <label
      className={`refresh-control-toggle${autoRefresh ? ' is-on' : ''}`}
      title={autoHint}
    >
      <Switch size="sm" checked={autoRefresh} onChange={onAutoRefreshChange} />
      <span>{autoLabel}</span>
    </label>
    <span className="refresh-control-divider" aria-hidden="true" />
    <button
      type="button"
      className="btn btn-sm refresh-control-action"
      onClick={onRefresh}
      disabled={loading}
      aria-busy={loading || false}
    >
      <RefreshCw
        size={ICON_SIZE['xs']}
        className={loading ? 'is-spinning' : undefined}
      />
      <span>{refreshLabel}</span>
    </button>
  </div>
);
