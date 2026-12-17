import { expect, test } from 'vitest';
import type { LocalMachineSnapshot } from './api';
import { hostResources } from './host-resources';
const machine = { sampledAt: 100, ramUsedBytes: 300, ramTotalBytes: 1000, vram: { at: 100, usedBytes: 200, totalBytes: 800 } } as LocalMachineSnapshot;
test('stopped model projects total host occupancy from baseline plus increment', () => {
  const value=hostResources(machine,{vramBytes:100,ramBytes:50},false,100);
  expect(value.vramBytes).toBe(300); expect(value.ramBytes).toBe(350);
});
test('live usage is host measurement without double-counting model budget', () => {
  const value=hostResources(machine,{vramBytes:100,ramBytes:50},true,100);
  expect(value.vramBytes).toBe(200); expect(value.ramBytes).toBe(300);
});
test('missing budget or stale baseline is unknown, not zero or model-only occupancy', () => {
  expect(hostResources(machine,{vramBytes:null,ramBytes:50},false,100).vramBytes).toBeNull();
  expect(hostResources(machine,{vramBytes:100,ramBytes:50},false,40000).ramBytes).toBeNull();
  expect(hostResources(null,{vramBytes:100,ramBytes:50},true,100).vramBytes).toBeNull();
});
