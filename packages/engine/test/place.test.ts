import { describe, expect, it } from 'vitest';
import { place } from '../src/place.ts';
import { T0 } from './helpers.ts';

describe('place', () => {
  it('is the share of the run time already covered', () => {
    expect(place(120, T0 + 60_000, T0)).toEqual({ fraction: 0.5, eta: 60 });
    expect(place(120, T0 + 30_000, T0)).toEqual({ fraction: 0.75, eta: 30 });
  });

  it('holds at the previous station while more than the run time remains', () => {
    expect(place(120, T0 + 200_000, T0)).toEqual({ fraction: 0, eta: -1 });
  });

  it('sits at the platform once due', () => {
    expect(place(120, T0, T0)).toEqual({ fraction: 1, eta: 0 });
    expect(place(120, T0 - 10_000, T0)).toEqual({ fraction: 1, eta: 0 });
  });

  it('survives a zero run time', () => {
    expect(place(0, T0 + 5_000, T0)).toEqual({ fraction: 0, eta: -1 });
    expect(place(0, T0, T0)).toEqual({ fraction: 1, eta: 0 });
  });
});
