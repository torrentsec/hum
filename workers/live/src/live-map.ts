// The Durable Object "london" (docs/SPEC.md §4.2): stores the latest snapshot
// and fans each push out to every WebSocket. Uses the Hibernation API, so idle
// sockets cost nothing. With `POLL` on (§4.4, experiment) it polls TfL and runs
// the engine itself on an alarm chain, and refuses pushes.

import { DurableObject } from 'cloudflare:workers';
import {
  bearer,
  corsHeaders,
  decide,
  deltaFrame,
  helloFrame,
  MAX_PUSH_BYTES,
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
} from './protocol.ts';
import { stationOf, type Board } from './poll/board.ts';
import { noCard, type TrainCard } from './poll/train.ts';
import { Poller } from './poll/poller.ts';
import { headways, network, POLL_ON, shared, tflCrowd, tflFetch } from './poll/runtime.ts';

/**
 * Secrets, set with `wrangler secret put` (never in config): INGEST_TOKEN, and
 * TFL_APP_KEY, optional, for polling (§4.4).
 */
export type LiveEnv = Env & {
  INGEST_TOKEN?: string;
  ORIGINS?: string;
  POLL?: string;
  TFL_APP_KEY?: string;
};

/** A socket may ask for a resync at most this often. */
const RESYNC_EVERY_MS = 5_000;
/** A socket may ask for a station's board at most this often (the sheet asks every 30 s). */
const STATION_EVERY_MS = 1_000;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

function parseOr(text: string | null, fallback: unknown): unknown {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return fallback;
  }
}

interface Attachment {
  lastResync: number;
  lastStation: number;
  lastTrain: number;
}

export class LiveMap extends DurableObject<LiveEnv> {
  private readonly sql: SqlStorage;
  private head: Head | null = null;
  private loaded = false;
  /** Whether this instance has checked that the poll alarm is set. */
  private looping = false;

  constructor(ctx: DurableObjectState, env: LiveEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS snapshot (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      seq INTEGER NOT NULL, ts INTEGER NOT NULL, net TEXT NOT NULL, boot INTEGER NOT NULL,
      body TEXT NOT NULL)`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private load(): Head | null {
    if (this.loaded) return this.head;
    this.loaded = true;
    const row = this.sql
      .exec<{
        seq: number;
        ts: number;
        net: string;
        boot: number;
        body: string;
      }>('SELECT seq, ts, net, boot, body FROM snapshot WHERE id = 1')
      .toArray()[0];
    this.head = row
      ? { seq: row.seq, ts: row.ts, net: row.net, boot: row.boot, snap: row.body }
      : null;
    return this.head;
  }

  private meta(key: string): string | null {
    const row = this.sql
      .exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)
      .toArray()[0];
    return row?.value ?? null;
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origins = parseOrigins(this.env.ORIGINS);
    const origin = request.headers.get('origin');
    if (POLL_ON) await this.startLoop();
    const stationId = request.method === 'GET' ? stationPath(url.pathname) : null;
    if (stationId !== null) return this.station(stationId, corsHeaders(origin, origins));
    const trainId = request.method === 'GET' ? trainPath(url.pathname) : null;
    if (trainId !== null)
      return json(this.train(trainId, Date.now()), 200, corsHeaders(origin, origins));
    switch (`${request.method} ${url.pathname}`) {
      case 'POST /ingest':
        if (POLL_ON) return json({ error: 'polling: this Worker fetches TfL itself' }, 409);
        return this.ingest(request);
      case 'GET /ws':
        if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
          return json({ error: 'expected a WebSocket upgrade' }, 426);
        }
        if (!originAllowed(origin, origins)) return json({ error: 'origin not allowed' }, 403);
        return this.openSocket();
      case 'GET /snapshot':
        return this.snapshot(request, corsHeaders(origin, origins));
      case 'GET /health':
        return this.health(corsHeaders(origin, origins));
      default:
        return json({ error: 'not found' }, 404);
    }
  }

  private async ingest(request: Request): Promise<Response> {
    if (
      !(await tokenMatches(bearer(request.headers.get('authorization')), this.env.INGEST_TOKEN))
    ) {
      return json({ error: 'unauthorised' }, 401);
    }
    const length = Number(request.headers.get('content-length') ?? 0);
    if (length > MAX_PUSH_BYTES) return json({ error: 'too large' }, 413);
    const text = await request.text();
    if (text.length > MAX_PUSH_BYTES) return json({ error: 'too large' }, 413);
    const envelope = parseEnvelope(text);
    if (typeof envelope === 'string') return json({ error: envelope }, 400);

    // The snapshot's own `ts` (position time) is near its start; avoid parsing ~20 KB.
    const ts = Number(/^\{[^{[]*?"ts":(\d+)/.exec(envelope.snap)?.[1] ?? envelope.sent);
    const result = this.accept(envelope, ts, Date.now());
    if (result.action === 'stale') return json({ error: 'stale', seq: result.seq }, 409);
    return json({ ok: true, ...result });
  }

  /** Stores a new head and sends it to every socket (a push, or a poll window's merge). */
  private accept(
    envelope: Envelope,
    ts: number,
    now: number,
  ): { action: 'stale' | 'delta' | 'full'; seq: number | null; sockets: number } {
    const head = this.load();
    const action = decide(head, envelope);
    if (action === 'stale') return { action, seq: head?.seq ?? null, sockets: 0 };
    const next: Head = {
      seq: envelope.seq,
      ts,
      net: envelope.net,
      boot: envelope.boot,
      snap: envelope.snap,
    };
    this.sql.exec(
      `INSERT INTO snapshot (id, seq, ts, net, boot, body) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, ts = excluded.ts, net = excluded.net,
       boot = excluded.boot, body = excluded.body`,
      next.seq,
      next.ts,
      next.net,
      next.boot,
      next.snap,
    );
    this.sql.exec(
      'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?), (?, ?), (?, ?)',
      'lastPush',
      String(now),
      'health',
      JSON.stringify(envelope.health),
      'overlays',
      JSON.stringify(envelope.overlays),
    );
    this.head = next;
    this.loaded = true;

    const frame = action === 'full' ? helloFrame(next, now) : deltaFrame(envelope.delta, now);
    let sent = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(frame);
        sent++;
      } catch {
        // A socket closing mid-send; the runtime cleans it up.
      }
    }
    return { action, seq: next.seq, sockets: sent };
  }

  /** Sets the poll alarm if none is set: any request restarts a loop that stopped. */
  private async startLoop(): Promise<void> {
    if (this.looping) return;
    this.looping = true;
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + 100);
    }
  }

  /** This isolate's poller, or one restored from the last checkpoint. */
  private poller(): Poller {
    shared.poller ??= Poller.create(
      network(),
      Date.now(),
      parseOr(this.meta('poll'), null),
      headways(),
    );
    return shared.poller;
  }

  /**
   * One step of the poll loop (§4.4): a slice of lines, or the window's merge.
   * A retried alarm means the one before failed (threw, or ran out of CPU): the
   * poller halves its budget.
   */
  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    if (!POLL_ON) return;
    const poller = this.poller();
    const retried = (info?.retryCount ?? 0) > 0;
    const key = this.env.TFL_APP_KEY;
    const merged = await poller.step(Date.now(), tflFetch(key), retried, tflCrowd(key));
    // One line per step: joined with the platform's CPU time, it shows which estimates are off.
    if (poller.lastStep) console.info(JSON.stringify({ step: poller.lastStep, retried }));
    if (merged) {
      const now = Date.now();
      const { health, ts, ...rest } = merged;
      this.accept({ v: 1, ...rest, sent: now, overlays: null, health }, ts, now);
      this.sql.exec(
        'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)',
        'poll',
        poller.checkpoint(now),
      );
    }
    await this.ctx.storage.setAlarm(poller.nextAt(Date.now()));
  }

  private openSocket(): Response {
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      lastResync: 0,
      lastStation: 0,
      lastTrain: 0,
    } satisfies Attachment);
    const head = this.load();
    if (head) server.send(helloFrame(head, Date.now()));
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== 'string') return;
    const msg = readClientMessage(message);
    if (!msg) return;
    const now = Date.now();
    const saved = ws.deserializeAttachment() as Partial<Attachment> | null;
    const att: Attachment = { lastResync: 0, lastStation: 0, lastTrain: 0, ...saved };
    if (msg.type === 'resync') {
      if (now - att.lastResync < RESYNC_EVERY_MS) return;
      ws.serializeAttachment({ ...att, lastResync: now } satisfies Attachment);
      const head = this.load();
      if (head) ws.send(helloFrame(head, now));
      return;
    }
    if (msg.type === 'train') {
      if (now - att.lastTrain < STATION_EVERY_MS) return;
      ws.serializeAttachment({ ...att, lastTrain: now } satisfies Attachment);
      ws.send(trainFrame(this.train(msg.id, now)));
      return;
    }
    // A station's next trains (§11): on the socket, so an open sheet costs no
    // request of its own (incoming messages count 1/20 of a request).
    if (now - att.lastStation < STATION_EVERY_MS) return;
    ws.serializeAttachment({ ...att, lastStation: now } satisfies Attachment);
    const b = this.board(msg.id, now);
    if (b) ws.send(stationFrame(b));
  }

  override webSocketClose(ws: WebSocket, code: number): void {
    // 1005/1006 carry no code a client may echo back.
    ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
  }

  private snapshot(request: Request, cors: Record<string, string>): Response {
    const head = this.load();
    if (!head) return json({ error: 'no data yet' }, 503, cors);
    const etag = `"${head.boot.toString(36)}-${String(head.seq)}"`;
    const headers = {
      ...cors,
      etag,
      'cache-control': 'public, max-age=5',
      'content-type': 'application/json',
    };
    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(head.snap, { headers });
  }

  /** Next trains at one station from the poller's latest predictions (§11); no upstream call. */
  private station(id: string, cors: Record<string, string>): Response {
    const b = this.board(id, Date.now());
    if (!b) return json({ error: 'no such station' }, 404, cors);
    return json(b, 200, cors);
  }

  /** A station's board, or null for an id that is not a station on the network. */
  private board(id: string, now: number): Board | null {
    if (stationOf(network(), id) === null) return null;
    return (
      (POLL_ON ? shared.poller?.board(id, now) : null) ?? {
        id,
        now,
        live: false,
        trains: [],
        busy: null,
      }
    );
  }

  /** A train's journey from the latest predictions (§11); no upstream call. */
  private train(id: number, now: number): TrainCard {
    return (POLL_ON ? shared.poller?.train(id, now) : null) ?? noCard(id, now);
  }

  private health(cors: Record<string, string>): Response {
    const head = this.load();
    const lastPush = Number(this.meta('lastPush') ?? 0);
    const now = Date.now();
    const ingest = parseOr(this.meta('health'), null);
    return json(
      {
        ok: head !== null && now - lastPush < 90_000,
        lastPush: lastPush || null,
        ageS: lastPush ? Math.round((now - lastPush) / 1000) : null,
        seq: head?.seq ?? null,
        net: head?.net ?? null,
        sockets: this.ctx.getWebSockets().length,
        mode: POLL_ON ? 'poll' : 'push',
        ingest,
        poll: POLL_ON ? (shared.poller?.health() ?? null) : null,
      },
      200,
      cors,
    );
  }
}
