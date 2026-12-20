import { describe, expect, it } from 'vitest';
import { lineOpacity } from './map-layers.ts';

describe('lineOpacity', () => {
  it('is a plain number when every line shows', () => {
    expect(lineOpacity('line-core', [])).toBe(0.95);
    expect(lineOpacity('line-glow', [])).toBe(0.3);
  });

  it('fades the hidden lines to a trace and drops their glow', () => {
    expect(lineOpacity('line-core', ['dlr', 'tram'])).toEqual([
      'case',
      ['in', ['get', 'id'], ['literal', ['dlr', 'tram']]],
      0.12,
      0.95,
    ]);
    expect(lineOpacity('line-glow', ['dlr'])).toEqual([
      'case',
      ['in', ['get', 'id'], ['literal', ['dlr']]],
      0,
      0.3,
    ]);
    // A hidden line's long gaps go with its glow.
    expect(lineOpacity('line-heat', ['dlr'])).toEqual([
      'case',
      ['in', ['get', 'id'], ['literal', ['dlr']]],
      0,
      0.85,
    ]);
  });
});
