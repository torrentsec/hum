import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('../../../', import.meta.url));
export const RAW_DIR = `${REPO}fixtures/raw/route-sequence`;
export const OSM_DIR = `${REPO}fixtures/raw/osm`;
export const TRAM_DIR = `${REPO}fixtures/raw/tram-timetable`;
export const LINE_TT_DIR = `${REPO}fixtures/raw/line-timetable`;
export const OUT_DIR = `${REPO}apps/web/public/geo`;
