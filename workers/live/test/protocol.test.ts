import { describe, expect, it } from 'vitest';
import {
  bearer,
  corsHeaders,
  decide,
  deltaFrame,
  helloFrame,
  originAllowed,
  parseEnvelope,
  parseOrigins,
  readClientMessage,
  stationFrame,
  stationPath,
  trainFrame,
  trainPath,
  tokenMatches,
  type Envelope,
  type Head,
} from '../src/protocol.ts';

const snap = '{"v":1,"seq":7,"ts":1000,"net":"abc123","t":[],"locs":[],"heat":[]}';
const delta = '{"v":1,"seq":7,"ts":1000,"t":[[1,0,2,500,10,0,0,-1]],"locs":[],"gone":[],"heat":[]}';

const envelope = (over: Partial<Envelope> = {}): Envelope => ({
  v: 1,
  seq: 7,
  sent: 1500,
  net: 'abc123',
  boot: 100,
  snap,
  delta,
  overlays: null,
  health: null,
  ...over,
});

const head = (over: Partial<Head> = {}): Head => ({
  seq: 6,
  ts: 900,
  net: 'abc123',
  boot: 100,
  snap,
  ...over,
});

describe('parseEnvelope', () => {
  it('accepts a well-formed push', () => {
    const e = parseEnvelope(JSON.stringify(envelope({ health: { ticks: 3 } })));
    expect(e).toMatchObject({ seq: 7, net: 'abc123', boot: 100, health: { ticks: 3 } });
  });

  it.each([
    ['not json', 'not JSON'],
    ['[]', 'unsupported version'],
    [JSON.stringify({ ...envelope(), v: 2 }), 'unsupported version'],
    [JSON.stringify({ ...envelope(), seq: -1 }), 'bad seq'],
    [JSON.stringify({ ...envelope(), seq: 1.5 }), 'bad seq'],
    [JSON.stringify({ ...envelope(), boot: 'x' }), 'bad sent or boot'],
    [JSON.stringify({ ...envelope(), net: 'NOT-HEX' }), 'bad net'],
    [JSON.stringify({ ...envelope(), snap: { v: 1 } }), 'bad snap or delta'],
    [JSON.stringify({ ...envelope(), delta: '[1]' }), 'bad snap or delta'],
  ])('refuses %s', (text, reason) => {
    expect(parseEnvelope(text)).toBe(reason);
  });
});

describe('decide', () => {
  it('sends a full hello when nothing is stored', () => {
    expect(decide(null, envelope())).toBe('full');
  });
  it('forwards the delta for the next seq from the same ingest process', () => {
    expect(decide(head(), envelope())).toBe('delta');
  });
  it('refuses a repeat or an older seq', () => {
    expect(decide(head({ seq: 7 }), envelope())).toBe('stale');
    expect(decide(head({ seq: 9 }), envelope())).toBe('stale');
  });
  it('sends a full hello after an ingest restart or a network rebuild', () => {
    expect(decide(head({ seq: 50 }), envelope({ boot: 200 }))).toBe('full');
    expect(decide(head(), envelope({ net: 'def456' }))).toBe('full');
  });
  it('refuses a push from an older ingest process', () => {
    expect(decide(head({ boot: 300 }), envelope())).toBe('stale');
  });
});

describe('frames', () => {
  it('builds a hello that parses, with the stored snapshot inside', () => {
    const frame = JSON.parse(helloFrame(head(), 2000)) as Record<string, unknown>;
    expect(frame).toEqual({
      type: 'hello',
      v: 1,
      sent: 2000,
      net: 'abc123',
      snap: JSON.parse(snap) as unknown,
    });
  });
  it('builds a delta frame with type and sent first', () => {
    const text = deltaFrame(delta, 2000);
    expect(text.startsWith('{"type":"delta","sent":2000,"v":1,')).toBe(true);
    expect(JSON.parse(text)).toMatchObject({ type: 'delta', sent: 2000, seq: 7, gone: [] });
  });
});

describe('token', () => {
  const token = 'x'.repeat(40);
  it('reads a bearer header', () => {
    expect(bearer(`Bearer ${token}`)).toBe(token);
    expect(bearer('Basic abc')).toBeNull();
    expect(bearer(null)).toBeNull();
  });
  it('matches only the exact token', async () => {
    expect(await tokenMatches(token, token)).toBe(true);
    expect(await tokenMatches(`${token}y`, token)).toBe(false);
    expect(await tokenMatches(null, token)).toBe(false);
  });
  it('never matches when the secret is unset or too short', async () => {
    expect(await tokenMatches('', undefined)).toBe(false);
    expect(await tokenMatches('short', 'short')).toBe(false);
  });
});

describe('origins', () => {
  const allowed = parseOrigins(
    ' https://*.hum.pages.dev, https://hum.pages.dev/ ,http://localhost:5173',
  );
  it('parses and trims the list', () => {
    expect(allowed).toEqual([
      'https://*.hum.pages.dev',
      'https://hum.pages.dev',
      'http://localhost:5173',
    ]);
  });
  it.each([
    ['https://hum.pages.dev', true],
    ['https://phase-2.hum.pages.dev', true],
    ['http://localhost:5173', true],
    [null, true],
    ['https://evil.example', false],
    ['https://a.b.hum.pages.dev', false],
    ['http://phase-2.hum.pages.dev', false],
    ['https://hum.pages.dev.evil.example', false],
  ])('%s → %s', (origin, ok) => {
    expect(originAllowed(origin, allowed)).toBe(ok);
  });
  it('allows any origin with *', () => {
    expect(originAllowed('https://anything.example', ['*'])).toBe(true);
  });
  it('adds CORS headers only for an allowed browser origin', () => {
    expect(corsHeaders('https://hum.pages.dev', allowed)).toEqual({
      'access-control-allow-origin': 'https://hum.pages.dev',
      vary: 'Origin',
    });
    expect(corsHeaders('https://evil.example', allowed)).toEqual({});
    expect(corsHeaders(null, allowed)).toEqual({});
  });
});

describe('station requests (§11)', () => {
  it('takes a NaPTAN-shaped id from the path, else nothing', () => {
    expect(stationPath('/station/940GZZLUKSX')).toBe('940GZZLUKSX');
    expect(stationPath('/station/')).toBeNull();
    expect(stationPath('/station/abc')).toBeNull();
    expect(stationPath('/station/940GZZLUKSX/more')).toBeNull();
    expect(stationPath('/station/..%2Fhealth')).toBeNull();
    expect(stationPath('/stations/940GZZLUKSX')).toBeNull();
  });

  it('reads resync and station messages from a socket, and nothing else', () => {
    expect(readClientMessage('{"type":"resync"}')).toEqual({ type: 'resync' });
    expect(readClientMessage('{"type":"station","id":"940GZZLUKSX"}')).toEqual({
      type: 'station',
      id: '940GZZLUKSX',
    });
    expect(readClientMessage('{"type":"station","id":"../x"}')).toBeNull();
    expect(readClientMessage('{"type":"station"}')).toBeNull();
    expect(readClientMessage('{"type":"other"}')).toBeNull();
    expect(readClientMessage('null')).toBeNull();
    expect(readClientMessage('not json')).toBeNull();
    expect(readClientMessage(`{"type":"resync","pad":"${'x'.repeat(300)}"}`)).toBeNull();
  });

  it('frames a board for the socket', () => {
    const frame = JSON.parse(
      stationFrame({ id: '940GZZLUKSX', now: 5, live: false, trains: [] }),
    ) as unknown;
    expect(frame).toEqual({ type: 'station', id: '940GZZLUKSX', now: 5, live: false, trains: [] });
  });
});

describe('train requests (§11)', () => {
  it('reads the train id from the path, and nothing else', () => {
    expect(trainPath('/train/412')).toBe(412);
    expect(trainPath('/train/')).toBeNull();
    expect(trainPath('/train/-1')).toBeNull();
    expect(trainPath('/train/4x')).toBeNull();
    expect(trainPath('/train/4/5')).toBeNull();
  });

  it('reads train messages from a socket', () => {
    expect(readClientMessage('{"type":"train","id":412}')).toEqual({ type: 'train', id: 412 });
    expect(readClientMessage('{"type":"train","id":"412"}')).toBeNull();
    expect(readClientMessage('{"type":"train","id":-1}')).toBeNull();
    expect(readClientMessage('{"type":"train","id":1.5}')).toBeNull();
    expect(JSON.parse(trainFrame({ id: 412 }))).toEqual({ type: 'train', id: 412 });
  });
});
