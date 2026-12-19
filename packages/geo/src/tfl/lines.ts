// The TfL lines in the network (docs/SPEC.md §6.1; ids per the tfl-api skill).
// Names are plain text and colours are the official line colours (SPEC §15 Q2, Q3),
// ✅ from TfL's Colour Standard, Issue 11 (content.tfl.gov.uk/tfl-colour-standard.pdf,
// RGB values, checked 2026-12-19). `colourChecked` is false for a value not yet
// checked there; the build reports any.

export type Mode = 'tube' | 'dlr' | 'overground' | 'elizabeth-line' | 'tram';

export interface LineDef {
  id: string;
  mode: Mode;
  name: string;
  colour: string;
  colourChecked: boolean;
}

const line = (id: string, mode: Mode, name: string, colour: string): LineDef => ({
  id,
  mode,
  name,
  colour,
  colourChecked: true,
});

export const TFL_LINES: readonly LineDef[] = [
  line('bakerloo', 'tube', 'Bakerloo', '#B26300'),
  line('central', 'tube', 'Central', '#DC241F'),
  line('circle', 'tube', 'Circle', '#FFC80A'),
  line('district', 'tube', 'District', '#007D32'),
  line('hammersmith-city', 'tube', 'Hammersmith & City', '#F589A6'),
  line('jubilee', 'tube', 'Jubilee', '#838D93'),
  line('metropolitan', 'tube', 'Metropolitan', '#9B0058'),
  line('northern', 'tube', 'Northern', '#000000'),
  line('piccadilly', 'tube', 'Piccadilly', '#0019A8'),
  line('victoria', 'tube', 'Victoria', '#039BE5'),
  line('waterloo-city', 'tube', 'Waterloo & City', '#76D0BD'),
  line('dlr', 'dlr', 'DLR', '#00AFAD'),
  line('liberty', 'overground', 'Liberty', '#5D6061'),
  line('lioness', 'overground', 'Lioness', '#FAA61A'),
  line('mildmay', 'overground', 'Mildmay', '#0077AD'),
  line('suffragette', 'overground', 'Suffragette', '#5BBD72'),
  line('weaver', 'overground', 'Weaver', '#823A62'),
  line('windrush', 'overground', 'Windrush', '#ED1B00'),
  line('elizabeth', 'elizabeth-line', 'Elizabeth', '#60399E'),
  line('tram', 'tram', 'Tram', '#5FB526'),
];
