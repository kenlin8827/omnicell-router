import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveSessionDecisionMode,
  deriveSessionEntryMode,
  traceDecisionMode,
  type SessionDecisionMode,
  type SessionEntryMode,
} from '../../src/session/session-row.js';
import type { ExecutionTrace } from '../../src/trace/tracker.js';

// Only request.model and routing.reasonCode are read by deriveSessionEntryMode —
// build minimal fake traces instead of full pipeline runs.
const trace = (model: string, reasonCode?: string): ExecutionTrace =>
  ({ request: { model }, routing: { reasonCode } }) as unknown as ExecutionTrace;

describe('deriveSessionEntryMode (console tier-column entry mode)', () => {
  const cases: [string, ExecutionTrace[], SessionEntryMode][] = [
    ['bare auto turns → auto', [trace('auto'), trace('auto')], 'auto'],
    ['empty model counts as auto', [trace(''), trace('')], 'auto'],
    ['padded alias routes trimmed → auto', [trace(' lite ')], 'auto'],
    ['padded concrete model stays explicit', [trace(' alibaba/qwen3.8-flash ')], 'explicit'],
    ['tier-forced aliases count as auto', [trace('lite'), trace('lite')], 'auto'],
    ['all four tier aliases count as auto', [trace('lite'), trace('plus'), trace('pro'), trace('ultra')], 'auto'],
    ['bare auto + tier-forced alias = same family → auto', [trace('auto'), trace('plus')], 'auto'],
    ['tier-forced alias + concrete model → mixed', [trace('lite'), trace('alibaba/qwen3.8-flash')], 'mixed'],
    ['combo reasonCode turns → combo', [trace('my-combo', 'combo')], 'combo'],
    ['concrete model names → explicit', [trace('alibaba/qwen3.8-flash')], 'explicit'],
    ['auto + combo mix → mixed', [trace('auto'), trace('my-combo', 'combo')], 'mixed'],
    ['no traces → mixed (safe fallback)', [], 'mixed'],
  ];
  for (const [name, traces, expected] of cases) {
    it(name, () => {
      assert.equal(deriveSessionEntryMode(traces), expected);
    });
  }
});


describe('decisionMode (manual vs automatic routing classification)', () => {
  type RoutingFixture = {
    reasonCode?: string;
    decisionSource?: string;
    isPrimary?: boolean;
  };
  const routed = (routing: RoutingFixture | undefined, turnIndex: number | null = 0): ExecutionTrace =>
    ({ turnIndex, routing }) as unknown as ExecutionTrace;

  const cases: [string, ExecutionTrace[], SessionDecisionMode | null][] = [
    ['forced tier alias → manual', [routed({ decisionSource: 'forced', reasonCode: 'forced', isPrimary: true })], 'manual'],
    ['explicit model (forced source) → manual', [routed({ decisionSource: 'forced', reasonCode: 'explicit.model', isPrimary: true })], 'manual'],
    ['combo → manual', [routed({ decisionSource: 'combo', reasonCode: 'combo', isPrimary: true })], 'manual'],
    ['global mode pin → manual', [routed({ decisionSource: 'mode', reasonCode: 'mode', isPrimary: true })], 'manual'],
    ['directive override on automatic turn → manual', [routed({ decisionSource: 'default', reasonCode: 'directive.tier_up', isPrimary: true })], 'manual'],
    ['judge prior → auto', [routed({ decisionSource: 'judge_prior', reasonCode: 'judge.system_one', isPrimary: true })], 'auto'],
    ['route entry hit → auto', [routed({ decisionSource: 'route_entry', reasonCode: 'entry.hit', isPrimary: true })], 'auto'],
    ['auto default → auto', [routed({ decisionSource: 'default', reasonCode: 'auto.default', isPrimary: true })], 'auto'],
    ['continuation source is skipped', [routed({ decisionSource: 'session_pinned', reasonCode: 'session.continuation', isPrimary: false })], null],
    ['non-primary forced trace is skipped', [routed({ decisionSource: 'forced', reasonCode: 'forced', isPrimary: false })], null],
    ['helper turn (turnIndex null) is skipped', [routed({ decisionSource: 'default', reasonCode: 'auto.default', isPrimary: true }, null)], null],
    ['only continuation does not override a manual primary', [
      routed({ decisionSource: 'forced', reasonCode: 'forced', isPrimary: true }),
      routed({ decisionSource: 'session_pinned', reasonCode: 'session.continuation', isPrimary: false }),
    ], 'manual'],
    ['manual + auto primary turns → mixed', [
      routed({ decisionSource: 'forced', reasonCode: 'forced', isPrimary: true }),
      routed({ decisionSource: 'judge_prior', reasonCode: 'judge.system_one', isPrimary: true }),
    ], 'mixed'],
    ['no traces → null', [], null],
    ['legacy forced code without source → manual', [routed({ reasonCode: 'forced' })], 'manual'],
    ['legacy entry.hit code without source → auto', [routed({ reasonCode: 'entry.hit' })], 'auto'],
    ['unknown legacy code → null (no guess)', [routed({ reasonCode: 'session.ratchet' })], null],
  ];
  for (const [name, traces, expected] of cases) {
    it(name, () => {
      assert.equal(deriveSessionDecisionMode(traces), expected);
    });
  }

  it('classifies directive-bearing continuations as manual', () => {
    assert.equal(
      traceDecisionMode({
        reasonCode: 'directive.tier_down',
        decisionSource: 'session_pinned',
        isPrimary: false,
      } as unknown as ExecutionTrace['routing']),
      'manual',
    );
  });
});
