import { describe, expect, it } from 'vitest';
import { engineLaunchableHere } from './local-engine-build';

const runtime = { placement: 'gateway' } as never;
const install = { target: 'cpu', version: '1', installDir: '/x', binaries: [] } as never;

describe('engineLaunchableHere', () => {
  it('requires an installed build or a declared launch row', () => {
    expect(engineLaunchableHere({ runtime, installs: [], launchTargets: [] })).toBe(false);
    expect(engineLaunchableHere({ runtime, installs: [install], launchTargets: [] })).toBe(true);
    expect(engineLaunchableHere({ runtime, installs: [], launchTargets: [install] })).toBe(true);
  });

  it('is false for an install-only engine and for a missing row', () => {
    expect(engineLaunchableHere({ runtime: null, installs: [install], launchTargets: [install] })).toBe(false);
    expect(engineLaunchableHere(undefined)).toBe(false);
  });
});
