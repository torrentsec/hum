// The TfL lines in the network (docs/SPEC.md §6.1; ids per the tfl-api skill).
// Names are plain text and colours are the official line colours (SPEC §15 Q2, Q3).
// `colourChecked` is false until the value is checked against TfL's published
// colour standard; the build reports any unchecked colour.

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
  colourChecked: false,
});

export const TFL_LINES: readonly LineDef[] = [
  line('bakerloo', 'tube', 'Bakerloo', '#B36305'),
  line('central', 'tube', 'Central', '#E32017'),
  line('circle', 'tube', 'Circle', '#FFD300'),
  line('district', 'tube', 'District', '#00782A'),
  line('hammersmith-city', 'tube', 'Hammersmith & City', '#F3A9BB'),
  line('jubilee', 'tube', 'Jubilee', '#A0A5A9'),
  line('metropolitan', 'tube', 'Metropolitan', '#9B0056'),
  line('northern', 'tube', 'Northern', '#000000'),
  line('piccadilly', 'tube', 'Piccadilly', '#003688'),
  line('victoria', 'tube', 'Victoria', '#0098D4'),
  line('waterloo-city', 'tube', 'Waterloo & City', '#95CDBA'),
  line('dlr', 'dlr', 'DLR', '#00A4A7'),
  line('liberty', 'overground', 'Liberty', '#61686B'),
  line('lioness', 'overground', 'Lioness', '#FFA600'),
  line('mildmay', 'overground', 'Mildmay', '#006FE6'),
  line('suffragette', 'overground', 'Suffragette', '#18A95D'),
  line('weaver', 'overground', 'Weaver', '#9B0058'),
  line('windrush', 'overground', 'Windrush', '#DC241F'),
  line('elizabeth', 'elizabeth-line', 'Elizabeth', '#6950A1'),
  line('tram', 'tram', 'Tram', '#84B817'),
];
