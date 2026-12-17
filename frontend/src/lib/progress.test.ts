import { expect, test } from 'vitest';
import { progressPercent } from './progress';
test('all progress meters bound finite values and preserve unknown', () => {
  for (const [value, result] of [[-10,0],[0,0],[22.2/24*100,92.5],[100,100],[200,100]]) expect(progressPercent(value)).toBeCloseTo(result);
  for(const value of [null,undefined,NaN,Infinity,-Infinity]) expect(progressPercent(value)).toBeNull();
});
