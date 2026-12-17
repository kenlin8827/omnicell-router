import { expect, test } from 'vitest';
import type { LocalMachineSnapshot, LocalRun } from './api';
import { resourcesForRun } from './run-resources';

const run = { pid: 10, startedAt: Date.now() - 1000, aux: [{ pid: 20 }] } as LocalRun;
const machine = {
  sampledAt: Date.now(),
  processes: [{pid:10,parentPid:1,rssBytes:10},{pid:11,parentPid:10,rssBytes:20},{pid:12,parentPid:11,rssBytes:30},{pid:20,parentPid:1,rssBytes:40},{pid:99,parentPid:1,rssBytes:1000}],
  vram: { at:Date.now(), procs:[{pid:12,usedBytes:400},{pid:20,usedBytes:100},{pid:99,usedBytes:9999}] },
} as unknown as LocalMachineSnapshot;

test('attributes descendants and declared sidecars without claiming unrelated GPU usage', () => {
  expect(resourcesForRun(run,machine)).toEqual({vramBytes:500,ramBytes:100});
});
test('missing process readings stay unknown instead of whole-machine usage or zero', () => {
  expect(resourcesForRun(run,{...machine,processes:[],vram:{...machine.vram!,procs:[]}})).toEqual({vramBytes:null,ramBytes:null});
  expect(resourcesForRun(run,null)).toEqual({vramBytes:null,ramBytes:null});
});
test('samples from before the run and old GPU readings cannot belong to it', () => {
  expect(resourcesForRun(run,{...machine,sampledAt:99})).toEqual({vramBytes:null,ramBytes:null});
  expect(resourcesForRun(run,{...machine,vram:{...machine.vram!,at:99}}).vramBytes).toBeNull();
});

