/** Console inference billing extension. Only a balance debit belongs in the
 * workspace-spend observation (not list price, BYOK, or Go allowance). */
export function openCodeBalanceCost(raw: unknown): { openCodeBalanceCostUsd?: number } {
  if (!raw || typeof raw !== 'object') return {};
  const { cost, opencode } = raw as { cost?: unknown; opencode?: { billing_source?: unknown; estimated?: unknown } };
  return opencode?.billing_source === 'balance' && opencode.estimated !== true &&
    typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
    ? { openCodeBalanceCostUsd: cost }
    : {};
}
