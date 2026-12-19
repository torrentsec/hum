import { describe, expect, it } from 'vitest';
import { cleanName, decodeEntities, normaliseName } from './names.ts';

describe('cleanName', () => {
  it.each([
    ['High Barnet Underground Station', 'High Barnet'],
    ['Paddington (H&C Line)-Underground', 'Paddington (H&C Line)'],
    ['Bank DLR Station', 'Bank'],
    ['Stratford (London) Rail Station', 'Stratford'],
    ['Wimbledon Tram Stop', 'Wimbledon'],
    ['New Cross Station', 'New Cross'],
    ['Battersea Power Station Underground Station', 'Battersea Power Station'],
    ['Battersea Power Station', 'Battersea Power Station'],
    [
      'Edgware Road (Circle Line)  &harr;  Hammersmith (H&C Line) ',
      'Edgware Road (Circle Line) ↔ Hammersmith (H&C Line)',
    ],
  ])('%s → %s', (raw, clean) => {
    expect(cleanName(raw)).toBe(clean);
  });
});

describe('normaliseName', () => {
  it('matches the spellings seen in currentLocation (SPEC §5.9)', () => {
    expect(normaliseName('Kings Cross St. Pancras')).toBe(normaliseName("King's Cross St Pancras"));
    expect(normaliseName('Northwick Park and  Preston Road')).toBe(
      normaliseName('Northwick Park & Preston Road'),
    );
    expect(normaliseName('Hammersmith (Dist&Picc Line)')).toBe('hammersmith');
    expect(normaliseName('Harrow-on-the-Hill')).toBe('harrow on the hill');
  });

  it('decodes numeric entities', () => {
    expect(decodeEntities('St&#39;s &#x2194; x &bogus;')).toBe("St's ↔ x &bogus;");
  });
});
