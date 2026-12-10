/**
 * Console-local provider consumption order, shared by the Providers page (the
 * ONLY editing surface) and Model Combos (auto-create and the per-combo
 * reorder action). Earlier = tried first; it is a creation/ordering preference,
 * never inferred from connectivity, def-file order or tier rank.
 *
 * The key keeps its historical `ocr_comboAuto_` prefix so a preference saved
 * before the control moved survives. It is still not routing config: the
 * generated combo member order is the durable artifact.
 */
export const PROVIDER_PRIORITY_KEY = 'ocr_comboAuto_providerPriority';

/** Trim, drop blanks, and de-duplicate case-insensitively while preserving the
 *  first spelling and the declared order. */
export const normalizeProviderPriority = (values: readonly unknown[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
};

/** Move one provider to a 0-based slot in a COPY of `order`. Pure: the caller
 *  owns the draft and persists it only when the dialog is confirmed. */
export const moveProviderToPriority = (order: readonly string[], id: string, index: number): string[] => {
  const next = order.slice();
  const from = next.indexOf(id);
  if (from < 0 || !Number.isFinite(index)) return next;
  const to = Math.min(next.length - 1, Math.max(0, Math.round(index)));
  if (to === from) return next;
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
};

export const readProviderPriority = (): string[] => {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PROVIDER_PRIORITY_KEY) || '[]');
    return Array.isArray(raw) ? normalizeProviderPriority(raw) : [];
  } catch {
    return [];
  }
};

export const writeProviderPriority = (values: readonly string[]): void => {
  try {
    localStorage.setItem(PROVIDER_PRIORITY_KEY, JSON.stringify(normalizeProviderPriority(values)));
  } catch {
    /* storage unavailable — the current window keeps its in-memory order */
  }
};
