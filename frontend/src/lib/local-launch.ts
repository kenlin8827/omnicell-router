import type { LocalInstalledModel, LocalLaunchDefaults, LocalPlanResponse, LocalRun } from './api';
import { engineProfileOf } from './local-profile';

interface LaunchChoice { engine: string; target: string; backend: string }
export type LaunchRecommendationMode = 'balanced' | 'performance';

/** Restore the last successful pair, including CPU selections. An unavailable
 * pair returns null so the caller can offer a fresh recommendation. Older run
 * records without launchHistory still carry readyAt as success provenance. */
export function rememberedEngineChoice<T extends LaunchChoice>(choices: readonly T[], model: LocalInstalledModel, runs: readonly LocalRun[] = []): T | null {
  const live = runs.filter((r) => r.modelId === model.id && ['starting', 'ready', 'stopping'].includes(r.status))
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  const last = live ?? [
    ...(model.launchHistory ?? []),
    ...runs.filter((r) => r.modelId === model.id && r.readyAt != null)
      .map((r) => ({ engine: r.engine, target: r.target, at: r.readyAt! })),
  ].sort((a, b) => b.at - a.at)[0];
  return choices.find((c) => c.engine === last?.engine && c.target === last?.target) ?? null;
}

export interface LaunchAssessment {
  engine: string;
  target: string;
  speed: number | null;
  vram: number | null;
  ram: number | null;
  pressure: number | null;
  disk: boolean;
  score: number;
}

const positive = (n: number | null | undefined): number | null =>
  n != null && Number.isFinite(n) && n > 0 ? n : null;

/** Compare at one context. Free memory is deliberately excluded: another
 * process's temporary allocation must not silently change engine preference.
 * Engine-only benchmarks lack target/argv provenance and remain display-only. */
export function rankLaunchPlans(rows: readonly { choice: LaunchChoice; plan: LocalPlanResponse }[], mode: LaunchRecommendationMode = 'balanced'): LaunchAssessment[] {
  const assessed = rows.filter(({ plan }) => !plan.commandError).map(({ choice, plan }) => {
    const speed = positive(plan.plan?.estTokPerSec ?? plan.declaration?.estTokPerSec);
    const vram = plan.plan?.vramBytes ?? plan.resourceEstimate?.vramBytes ?? null;
    const ram = plan.plan?.ramBytes ?? plan.declaration?.ramResident?.bytes ?? null;
    const ratios = [
      vram != null && positive(plan.vramMb) ? vram / (plan.vramMb! * 1_048_576) : null,
      ram != null && positive(plan.ramBytes) ? ram / plan.ramBytes : null,
    ].filter((v): v is number => v !== null && Number.isFinite(v));
    return { engine: choice.engine, target: choice.target, speed, vram, ram,
      pressure: ratios.length ? Math.max(...ratios) : null,
      disk: plan.plan?.diskStreamed === true || (ram !== null && plan.ramBytes > 0 && ram > plan.ramBytes),
      score: 0 };
  });
  const maxSpeed = Math.max(0, ...assessed.map((r) => r.speed ?? 0));
  if (!assessed.some((r) => r.speed !== null || r.pressure !== null)) return [];
  for (const row of assessed) {
    // Unknown is neutral, never fabricated zero usage or zero throughput.
    const speed = row.speed === null ? 0.5 : row.speed / maxSpeed;
    const resource = row.pressure === null ? 0.5 : 1 - Math.min(1, row.pressure);
    const speedWeight = mode === 'performance' ? 0.9 : 0.65;
    row.score = speedWeight * speed + (1 - speedWeight) * resource - (row.disk ? 0.2 : 0)
      - (row.pressure !== null && row.pressure > 1 ? 1 : 0);
  }
  return assessed.sort((a, b) => b.score - a.score);
}

/** Catalog order is the operator's priority. Prefer acceleration, then reuse
 * the last successful target within the winning engine when still available. */
export function bestEngineChoice<T extends LaunchChoice>(choices: readonly T[], model?: LocalInstalledModel): T | null {
  const accelerated = choices.filter((c) => c.backend !== 'cpu');
  const pool = accelerated.length ? accelerated : choices;
  const first = pool[0];
  if (!first) return null;
  const previous = model?.launchHistory?.filter((h) => h.engine === first.engine)
    .sort((a, b) => b.at - a.at)[0];
  return pool.find((c) => c.engine === first.engine && c.target === previous?.target) ?? first;
}

/** A live launch owns its form. Otherwise use the successful engine memory;
 * failed historical attempts must not override that memory. */
export function launchFormFor(model: LocalInstalledModel, choice: LaunchChoice, runs: readonly LocalRun[]): Partial<LocalLaunchDefaults> {
  const live = runs.find((r) => r.modelId === model.id && r.engine === choice.engine
    && r.target === choice.target && ['starting', 'ready', 'stopping'].includes(r.status));
  if (live?.options) return live.options;
  const remembered = model.launchDefaults?.[choice.engine];
  if (remembered) return remembered;
  const mode = engineProfileOf(model, choice.engine)?.resourceMode;
  return { headroom: mode !== 'performance' };
}
