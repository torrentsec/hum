import { describe, expect, it } from 'vitest';
import { clockOffset, predictionRows, responseOffset } from './arrivals.ts';
import type { Fetched } from './client.ts';

const NOW = Date.UTC(2026, 11, 21, 8, 0, 2);

const fetched = (offsetMs: number, age = 0, ok = true): Fetched => ({
  ok,
  status: ok ? 200 : 503,
  body: [],
  receivedAt: NOW,
  date: NOW - offsetMs,
  age,
  error: ok ? null : 'HTTP 503',
});

describe('clock offset', () => {
  it('uses Date alone (Age is the cache age, not clock skew), median, ±120 s clamp', () => {
    expect(responseOffset(fetched(1500, 40))).toBe(1500);
    expect(clockOffset([fetched(1000), fetched(3000), fetched(2000)])).toBe(2000);
    expect(clockOffset([fetched(1000), fetched(2000)])).toBe(1500);
    expect(clockOffset([fetched(500_000)])).toBe(120_000);
    expect(clockOffset([fetched(-500_000)])).toBe(-120_000);
  });

  it('ignores failed responses and missing Date headers', () => {
    expect(clockOffset([fetched(9000, 0, false), { ...fetched(7000), date: null }])).toBe(0);
    expect(responseOffset(fetched(9000, 0, false))).toBeNull();
  });
});

describe('prediction rows', () => {
  const record = {
    vehicleId: '201',
    lineId: 'victoria',
    direction: 'inbound',
    naptanId: '940GZZLUOXC',
    expectedArrival: new Date(NOW + 95_000).toISOString(),
    destinationNaptanId: '940GZZLUBXN',
    platformName: 'Southbound - Platform 4',
    currentLocation: 'Between Warren Street and Oxford Circus',
  };

  it('maps fields and computes eta on our clock', () => {
    expect(predictionRows([record], NOW, 2000)).toEqual([
      [
        'p',
        NOW,
        '201',
        'victoria',
        1,
        '940GZZLUOXC',
        97,
        '940GZZLUBXN',
        'Southbound - Platform 4',
        'Between Warren Street and Oxford Circus',
      ],
    ]);
  });

  it('turns blanks into nulls and falls back to the destination name', () => {
    const [row] = predictionRows(
      [
        {
          ...record,
          vehicleId: '',
          direction: '',
          destinationNaptanId: undefined,
          destinationName: 'Brixton',
          platformName: ' ',
          currentLocation: '',
        },
      ],
      NOW,
      0,
    );
    expect(row).toEqual(['p', NOW, null, 'victoria', 0, '940GZZLUOXC', 95, 'Brixton', null, null]);
  });

  it('skips records without a line, a stop or a parsable time, and non-list bodies', () => {
    const rows = predictionRows(
      [
        { ...record, lineId: undefined },
        { ...record, naptanId: '' },
        { ...record, expectedArrival: 'x' },
        7,
        null,
      ],
      NOW,
      0,
    );
    expect(rows).toEqual([]);
    expect(predictionRows({ message: 'error' }, NOW, 0)).toEqual([]);
  });
});
