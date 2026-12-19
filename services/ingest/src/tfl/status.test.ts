import { describe, expect, it } from 'vitest';
import { parseStatus, StatusTracker } from './status.ts';

const day1 = Date.UTC(2026, 11, 21, 8, 0);
const day2 = Date.UTC(2026, 11, 22, 0, 1);

const body = (centralSeverity: number): unknown => [
  {
    id: 'central',
    lineStatuses: [
      { statusSeverity: centralSeverity, reason: centralSeverity < 10 ? ' Minor delays ' : null },
    ],
  },
  {
    id: 'district',
    lineStatuses: [
      { statusSeverity: 6, reason: 'Severe delays' },
      { statusSeverity: 9, reason: 'Minor delays' },
    ],
  },
  { id: 'broken' },
];

describe('line status', () => {
  it('parses every status of every line, trimming reasons', () => {
    expect(parseStatus(body(9))).toEqual([
      { line: 'central', severity: 9, reason: 'Minor delays' },
      { line: 'district', severity: 6, reason: 'Severe delays' },
      { line: 'district', severity: 9, reason: 'Minor delays' },
    ]);
    expect(parseStatus({ message: 'nope' })).toBeNull();
  });

  it('logs every line first, then only changes, then everything again on a new day', () => {
    const tracker = new StatusTracker();
    const parsed = (sev: number) => parseStatus(body(sev)) ?? [];
    const diff = (sev: number, t: number) => {
      const { rows, commit } = tracker.diff(parsed(sev), t);
      commit();
      return rows;
    };
    expect(diff(10, day1)).toHaveLength(3);
    expect(diff(10, day1 + 120_000)).toEqual([]);
    expect(diff(9, day1 + 240_000)).toEqual([['p', day1 + 240_000, 'central', 9, 'Minor delays']]);
    expect(diff(9, day2)).toHaveLength(3);
  });

  it('repeats rows that were never committed, and logs a line that leaves the feed', () => {
    const tracker = new StatusTracker();
    const all = parseStatus(body(10)) ?? [];
    expect(tracker.diff(all, day1).rows).toHaveLength(3); // write failed: no commit
    const { rows, commit } = tracker.diff(all, day1 + 120_000);
    expect(rows).toHaveLength(3);
    commit();
    const withoutDistrict = all.filter((s) => s.line !== 'district');
    expect(tracker.diff(withoutDistrict, day1 + 240_000).rows).toEqual([
      ['p', day1 + 240_000, 'district', null, null],
    ]);
  });
});
