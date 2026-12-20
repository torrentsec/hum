// Stand-in parameters. Every number here is a placeholder to be replaced by a
// sourced value before a model's validation leans on it (docs/MODELS.md §5).
// ❓ = not verified against a published figure.

export interface LineParams {
  /** Passengers per train at the planning standing density. ❓ */
  cap: number;
  /** Coaches per train (coach loading observations). */
  coaches: number;
  /** Peak trains per hour per direction for the whole line, shared across its patterns. ❓ */
  tph: number;
}

/** By line id. Approximate rolling-stock capacities and peak frequencies, all ❓. */
export const LINE_PARAMS: Record<string, LineParams> = {
  bakerloo: { cap: 665, coaches: 7, tph: 20 },
  central: { cap: 930, coaches: 8, tph: 30 },
  circle: { cap: 865, coaches: 7, tph: 6 },
  district: { cap: 865, coaches: 7, tph: 24 },
  'hammersmith-city': { cap: 865, coaches: 7, tph: 6 },
  jubilee: { cap: 964, coaches: 7, tph: 30 },
  metropolitan: { cap: 1003, coaches: 8, tph: 16 },
  northern: { cap: 662, coaches: 6, tph: 40 },
  piccadilly: { cap: 684, coaches: 6, tph: 24 },
  victoria: { cap: 876, coaches: 8, tph: 36 },
  'waterloo-city': { cap: 534, coaches: 4, tph: 15 },
  dlr: { cap: 400, coaches: 3, tph: 30 },
  liberty: { cap: 680, coaches: 4, tph: 3 },
  lioness: { cap: 700, coaches: 5, tph: 6 },
  mildmay: { cap: 700, coaches: 5, tph: 8 },
  suffragette: { cap: 680, coaches: 4, tph: 4 },
  weaver: { cap: 700, coaches: 5, tph: 8 },
  windrush: { cap: 700, coaches: 5, tph: 16 },
  elizabeth: { cap: 1500, coaches: 9, tph: 24 },
  tram: { cap: 200, coaches: 1, tph: 12 },
};

export const DEFAULT_LINE: LineParams = { cap: 700, coaches: 5, tph: 8 };

/** Walking and waiting constants, seconds. All ❓ until TfL's interchange times are loaded. */
export const WALK = {
  /** Entrance to platform. */
  access: 120,
  /** Between two platforms of one station (same NaPTAN stop). */
  sameStation: 120,
  /** Between stops of one interchange complex (same hub). */
  sameHub: 240,
  /** Staying on the same platform to catch a later train of the same line. */
  samePlatform: 30,
} as const;

/** The route stand-in's change penalty in seconds, on top of walk and wait. ❓ */
export const CHANGE_PENALTY_S = 300;

/**
 * Relative demand per 15-min slot from 06:00 to 11:00, peaking 08:00–08:30. ❓
 * Slots outside the table use the nearest end value.
 */
export const PROFILE = [
  0.25, 0.32, 0.4, 0.48, 0.55, 0.68, 0.82, 0.94, 1.0, 1.0, 0.96, 0.86, 0.72, 0.58, 0.48, 0.42, 0.38,
  0.35, 0.33, 0.32,
];
export const PROFILE_START_S = 6 * 3600;
/** The PROFILE slots that DEFAULT_AM_TRIPS covers: 07:00–10:00. */
export const AM_SLOTS: readonly [number, number] = [4, 16];

/**
 * Trips in 07:00–10:00 across the TfL rail modes in the network, roughly
 * scaled from annual journeys (tube, Elizabeth line, Overground, DLR, trams). ❓
 */
export const DEFAULT_AM_TRIPS = 1_500_000;

/** Elizabeth-line-style coach loading is observed on these lines. */
export const COACH_LINES = ['elizabeth'];
