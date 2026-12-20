import { describe, expect, it } from 'vitest';
import {
  afterFailure,
  afterPoll,
  CEILING,
  coasts,
  FLOOR,
  grow,
  initialBudget,
  MERGE_MS,
  pack,
  parts,
  shrink,
  sliceTimes,
  WINDOW_MS,
  type Budget,
} from '../src/poll/plan.ts';

describe('budget (slow start, then additive increase; halve on failure)', () => {
  it('doubles from the floor up to the threshold, then grows by steps to the ceiling', () => {
    let b = initialBudget();
    expect(b.budget).toBe(FLOOR);
    const seen: number[] = [];
    for (let i = 0; i < 12; i++) {
      b = grow(b);
      seen.push(b.budget);
    }
    expect(seen.slice(0, 3)).toEqual([2_000, 3_000, 3_500]);
    expect(seen.at(-1)).toBe(CEILING);
  });

  it('on a failure halves the threshold and starts again from the floor', () => {
    const b: Budget = { budget: 5_600, ssthresh: 3_000, failures: 0 };
    const after = shrink(b);
    expect(after).toEqual({ budget: FLOOR, ssthresh: 2_800, failures: 1 });
    expect(shrink({ budget: FLOOR, ssthresh: FLOOR, failures: 3 })).toEqual({
      budget: FLOOR,
      ssthresh: FLOOR,
      failures: 4,
    });
    // Slow start stops at the lower threshold.
    expect(grow(grow(after)).budget).toBe(2_800);
    expect(grow(grow(grow(after))).budget).toBe(3_300);
  });
});

describe('pack (first-fit decreasing)', () => {
  const lines = [
    { line: 1, weight: 1_800 },
    { line: 2, weight: 1_000 },
    { line: 3, weight: 800 },
    { line: 4, weight: 500 },
    { line: 5, weight: 300 },
    { line: 6, weight: 100 },
  ];

  it('fills each slice up to the budget, heaviest lines first', () => {
    expect(pack(lines, 2_000)).toEqual([
      [1, 6],
      [2, 3],
      [4, 5],
    ]);
  });

  it('gives a line heavier than the budget a slice of its own', () => {
    expect(pack(lines, 600)).toEqual([[1], [2], [3], [4, 6], [5]]);
  });

  it('puts every line on its own at the floor of a tiny budget', () => {
    expect(pack(lines, 0)).toEqual([[1], [2], [3], [4], [5], [6]]);
    expect(pack([], 1_000)).toEqual([]);
  });

  it('puts at most 12 lines in a slice (each a request, retried up to twice: ≤ 36 of 50)', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ line: i, weight: 10 }));
    expect(pack(many, 100_000).map((s) => s.length)).toEqual([12, 12, 6]);
    expect(pack(lines, 2_000, 1)).toHaveLength(6);
  });
});

describe('parts (a heavy line runs over consecutive alarms)', () => {
  it('runs a line in one alarm up to the ceiling, then in two, then in three', () => {
    expect(parts(500)).toBe(1);
    expect(parts(CEILING)).toBe(1);
    expect(parts(CEILING + 1)).toBe(2);
    expect(parts(2 * CEILING)).toBe(2);
    expect(parts(2 * CEILING + 1)).toBe(3);
    expect(parts(10 * CEILING)).toBe(3);
  });
});

describe('afterPoll (empty lines back off)', () => {
  it('polls an empty line without trains every 2, 4, 8 then 16 windows', () => {
    let s = { weight: 100, empty: 0, next: 0, ok: -1 };
    const gaps: number[] = [];
    let w = 10;
    for (let i = 0; i < 6; i++) {
      s = afterPoll(s, 0, 0, w);
      gaps.push(s.next - w);
      w = s.next;
    }
    expect(gaps).toEqual([2, 4, 8, 16, 16, 16]);
    expect(s.weight).toBe(100);
  });

  it('keeps polling every window while the line has trains or predictions', () => {
    expect(afterPoll({ weight: 100, empty: 3, next: 0, ok: 2 }, 0, 2, 5)).toEqual({
      weight: 100,
      empty: 0,
      next: 6,
      ok: 5,
    });
    expect(afterPoll({ weight: 100, empty: 3, next: 0, ok: 2 }, 420, 0, 5)).toEqual({
      weight: 420,
      empty: 0,
      next: 6,
      ok: 5,
    });
  });
});

describe('a failed fetch (rate limits, SPEC §4.4)', () => {
  const s = { weight: 300, empty: 0, next: 9, ok: 8 };

  it('tries the line again next window, keeping what it knew', () => {
    expect(afterFailure(s, 9)).toEqual({ weight: 300, empty: 0, next: 10, ok: 8 });
  });

  it('leaves the trains alone for one window, then lets them go stale', () => {
    expect(coasts(s, 9)).toBe(true);
    expect(coasts(afterFailure(s, 9), 10)).toBe(false);
    expect(coasts({ ...s, ok: -1 }, 9)).toBe(false);
  });
});

describe('sliceTimes', () => {
  const W = 1_000 * WINDOW_MS;

  it('spreads the slices evenly from 2 s to 26 s into the window', () => {
    expect(sliceTimes(W, W, 4).map((t) => (t - W) / 1000)).toEqual([2, 10, 18, 26]);
    expect(sliceTimes(W, W, 1).map((t) => (t - W) / 1000)).toEqual([2]);
    expect(sliceTimes(W, W, 0)).toEqual([]);
  });

  it('starts from now when the window is under way, and squeezes in before the merge', () => {
    expect(sliceTimes(W, W + 14_000, 3).map((t) => (t - W) / 1000)).toEqual([14, 20, 26]);
    const late = sliceTimes(W, W + 27_000, 2);
    expect(late.every((t) => t >= W + 27_000 && t < W + MERGE_MS)).toBe(true);
  });
});
