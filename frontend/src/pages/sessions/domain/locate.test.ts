import { describe, expect, it } from 'vitest';
import { ancestorChain, pageForIndex } from './locate';

/**
 * Locate math for the chronology rail: index→page is exact (the summary order
 * shares the table's sort and page boundaries), and the ancestor unfold opens
 * every folded parent above a subagent target so it becomes reachable.
 */
describe('pageForIndex', () => {
  it('maps a 0-based summary index to a 1-based page number', () => {
    expect(pageForIndex(0, 20)).toBe(1);
    expect(pageForIndex(19, 20)).toBe(1);
    expect(pageForIndex(20, 20)).toBe(2);
    expect(pageForIndex(39, 20)).toBe(2);
    expect(pageForIndex(40, 20)).toBe(3);
  });

  it('clamps a zero page size instead of dividing by zero', () => {
    expect(pageForIndex(5, 0)).toBe(6);
  });
});

describe('ancestorChain', () => {
  it('walks parent → grandparent until a root', () => {
    const parentOf = new Map<string, string | null>([
      ['child', 'parent'],
      ['parent', 'grandparent'],
      ['grandparent', null],
    ]);
    expect(ancestorChain('child', parentOf)).toEqual(['parent', 'grandparent']);
  });

  it('returns an empty chain for a root with no parent', () => {
    const parentOf = new Map<string, string | null>([['root', null]]);
    expect(ancestorChain('root', parentOf)).toEqual([]);
  });

  it('stops at an unknown id without throwing', () => {
    const parentOf = new Map<string, string | null>([['child', 'ghost']]);
    expect(ancestorChain('child', parentOf)).toEqual(['ghost']);
  });

  it('defends against a self-loop', () => {
    const parentOf = new Map<string, string | null>([
      ['child', 'loop'],
      ['loop', 'loop'],
    ]);
    expect(ancestorChain('child', parentOf)).toEqual(['loop']);
  });
});
