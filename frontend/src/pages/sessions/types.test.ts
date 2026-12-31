import { afterEach, describe, expect, it } from 'vitest';
import { isSelectionIgnoredClick } from './types';

describe('isSelectionIgnoredClick', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('ignores copy targets marked data-selection-ignore and nested controls, but not the row', () => {
    document.body.innerHTML = `
      <div id="row">
        <span id="id" data-selection-ignore=""><span id="inner">id</span></span>
        <button id="btn">x</button>
        <div id="plain">plain</div>
      </div>`;
    expect(isSelectionIgnoredClick(document.getElementById('inner'))).toBe(true);
    expect(isSelectionIgnoredClick(document.getElementById('id'))).toBe(true);
    expect(isSelectionIgnoredClick(document.getElementById('btn'))).toBe(true);
    expect(isSelectionIgnoredClick(document.getElementById('plain'))).toBe(false);
    expect(isSelectionIgnoredClick(document.getElementById('row'))).toBe(false);
    expect(isSelectionIgnoredClick(null)).toBe(false);
  });
});
