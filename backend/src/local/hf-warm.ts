/**
 * Background warm loop for the marketplace's hot repos. Keeping the first
 * screenful of Recommended cards warm turns a console visit into cache hits:
 * the repo-keyed payload cache (fresh 12 h, SWR after) is filled before the
 * operator opens the tab, and the same 10-minute beat refreshes the trending
 * snapshot and default Hub search. Unref'd, so it never holds the process open.
 */
import { HF_MODEL_WARM_LIMIT, searchHfModelsWithMeta, warmHfModelPayloads } from './hf.js';
import { readHfRecommended } from './hf-recommended.js';

/** Same cadence as the recommended snapshot and repo-tree windows. */
export const HF_WARM_INTERVAL_MS = 10 * 60_000;
/** Let boot finish (routes, registry, listener) before the first refresh. */
export const HF_WARM_BOOT_DELAY_MS = 5_000;

let timer: ReturnType<typeof setInterval> | undefined;
let started = false;

export async function warmHotHfRepos(): Promise<void> {
  const [answer, defaultSearch] = await Promise.all([
    readHfRecommended({ wait: true }),
    searchHfModelsWithMeta('', 24, { background: true }).catch(() => null),
  ]);
  const repos = [...new Set([
    ...answer.items.map((item) => item.repo),
    ...(defaultSearch?.models.map((model) => model.id) ?? []),
  ])].slice(0, HF_MODEL_WARM_LIMIT);
  if (repos.length === 0) return;
  await warmHfModelPayloads(repos, { limit: HF_MODEL_WARM_LIMIT });
}

export function startHfWarmScheduler(): void {
  if (started) return;
  started = true;
  const run = () => { void warmHotHfRepos().catch(() => undefined); };
  const boot = setTimeout(run, HF_WARM_BOOT_DELAY_MS);
  boot.unref?.();
  timer = setInterval(run, HF_WARM_INTERVAL_MS);
  timer.unref?.();
}

export function stopHfWarmSchedulerForTests(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  started = false;
}
