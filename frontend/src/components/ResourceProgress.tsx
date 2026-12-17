import { resourceUsage } from '../lib/resource-usage';

/** Capacity occupancy, never GPU compute utilization or normalized attribution. */
export function ResourceProgress({ label, value, ratio, height = 6 }: {
  label: string;
  value: string;
  ratio: number | null;
  height?: number;
}) {
  const usage = resourceUsage(ratio);
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={usage.percent ?? undefined} aria-valuetext={value}
      data-resource-state={usage.percent == null ? 'unknown' : 'measured'}
      style={{ height, minHeight: height, flexShrink: 0, width: '100%', borderRadius: 999, background: 'var(--divider)', overflow: 'hidden' }}>
      {usage.percent != null && <div data-resource-fill="" style={{ display: 'block', width: `${usage.percent}%`, height: '100%', backgroundColor: usage.color, transition: 'width 0.3s ease, background-color 0.3s ease' }} />}
    </div>
  );
}
