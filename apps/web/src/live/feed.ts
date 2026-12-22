// The live feed (docs/SPEC.md §4.2, §11): a WebSocket to the live Worker,
// resync on a `seq` gap, backoff with jitter on failure, and GET /snapshot
// every 30 s while the socket is down.

import type { Delta, Snapshot } from '@hum/engine';

export type FeedEvent =
  | { type: 'snapshot'; snap: Snapshot; net: string; sent: number | null }
  | { type: 'delta'; delta: Delta; sent: number | null }
  /** A station's next trains (§11), the answer to `askStation`; checked by the sheet. */
  | { type: 'station'; board: unknown; sent: null }
  /** A train's journey (§11), the answer to `askTrain`; checked by the card. */
  | { type: 'train'; card: unknown; sent: null };

export interface FeedHandlers {
  onEvent: (event: FeedEvent) => void;
  /** Connection state, for the status line. */
  onState: (state: 'connecting' | 'live' | 'polling') => void;
}

const POLL_MS = 30_000;
const PING_MS = 45_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

/** The live Worker's base URL: `VITE_LIVE_URL` at build time, else this page's origin. */
export function liveBase(configured: string | undefined, origin: string): string {
  const base = configured && configured.trim() !== '' ? configured.trim() : origin;
  return base.replace(/\/+$/, '');
}

export function socketUrl(base: string): string {
  return `${base.replace(/^http/, 'ws')}/ws`;
}

/** Next reconnect delay: doubles from 1 s to 30 s, with ±25 % jitter. */
export function backoff(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** attempt);
  return Math.round(base * (0.75 + 0.5 * random()));
}

/**
 * Parses one server frame. Returns the event, its `seq` (null for a frame
 * outside the sequence), and whether a resync is needed (the delta's `seq`
 * doesn't follow the last one seen).
 */
export function readFrame(
  text: string,
  lastSeq: number | null,
): { event: FeedEvent; seq: number | null; resync: boolean } | null {
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof msg !== 'object' || msg === null) return null;
  const m = msg as Record<string, unknown>;
  const sent = typeof m['sent'] === 'number' ? m['sent'] : null;
  if (m['type'] === 'hello' && typeof m['snap'] === 'object' && m['snap'] !== null) {
    const snap = m['snap'] as Snapshot;
    return {
      event: {
        type: 'snapshot',
        snap,
        net: typeof m['net'] === 'string' ? m['net'] : snap.net,
        sent,
      },
      seq: snap.seq,
      resync: false,
    };
  }
  if (m['type'] === 'station') {
    return { event: { type: 'station', board: m, sent: null }, seq: null, resync: false };
  }
  if (m['type'] === 'train') {
    return { event: { type: 'train', card: m, sent: null }, seq: null, resync: false };
  }
  if (m['type'] === 'delta' && Array.isArray(m['t']) && typeof m['seq'] === 'number') {
    const delta = m as unknown as Delta;
    return {
      event: { type: 'delta', delta, sent },
      seq: delta.seq,
      resync: lastSeq !== null && delta.seq !== lastSeq + 1,
    };
  }
  return null;
}

export class LiveFeed {
  private readonly base: string;
  private readonly handlers: FeedHandlers;
  private socket: WebSocket | null = null;
  private attempt = 0;
  private lastSeq: number | null = null;
  private etag: string | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(base: string, handlers: FeedHandlers) {
    this.base = base;
    this.handlers = handlers;
  }

  start(): void {
    this.connect();
  }

  /**
   * Asks the server for a station's next trains (§11) on the open socket; the
   * answer comes as a `station` event. False when the socket is not open.
   */
  askStation(id: string): boolean {
    return this.ask({ type: 'station', id });
  }

  /** The same for a train's journey; the answer comes as a `train` event. */
  askTrain(id: number): boolean {
    return this.ask({ type: 'train', id });
  }

  private ask(message: object): boolean {
    const ws = this.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(message));
    return true;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.pollTimer);
    clearInterval(this.pingTimer);
    this.socket?.close(1000, 'bye');
  }

  private connect(): void {
    if (this.stopped) return;
    this.handlers.onState(this.attempt === 0 ? 'connecting' : 'polling');
    let ws: WebSocket;
    try {
      ws = new WebSocket(socketUrl(this.base));
    } catch {
      this.retry();
      return;
    }
    this.socket = ws;
    ws.onopen = () => {
      this.attempt = 0;
      clearTimeout(this.pollTimer);
      this.handlers.onState('live');
      clearInterval(this.pingTimer);
      // Answered by the Worker without waking the Durable Object.
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send('ping');
      }, PING_MS);
    };
    ws.onmessage = (e: MessageEvent) => {
      if (typeof e.data !== 'string' || e.data === 'pong') return;
      const frame = readFrame(e.data, this.lastSeq);
      if (!frame) return;
      if (frame.seq !== null) this.lastSeq = frame.seq;
      this.handlers.onEvent(frame.event);
      if (frame.resync && ws.readyState === WebSocket.OPEN) ws.send('{"type":"resync"}');
    };
    ws.onclose = () => {
      clearInterval(this.pingTimer);
      if (this.socket === ws) this.socket = null;
      this.retry();
    };
  }

  private retry(): void {
    if (this.stopped) return;
    if (this.attempt === 0) void this.poll();
    const delay = backoff(this.attempt++);
    setTimeout(() => {
      this.connect();
    }, delay);
  }

  /** GET /snapshot every 30 s while the socket is down. */
  private async poll(): Promise<void> {
    clearTimeout(this.pollTimer);
    if (this.stopped || this.socket?.readyState === WebSocket.OPEN) return;
    try {
      const res = await fetch(`${this.base}/snapshot`, {
        headers: this.etag ? { 'if-none-match': this.etag } : {},
      });
      if (res.ok) {
        this.etag = res.headers.get('etag');
        const snap = (await res.json()) as Snapshot;
        this.lastSeq = snap.seq;
        this.handlers.onEvent({ type: 'snapshot', snap, net: snap.net, sent: null });
      }
    } catch {
      // Offline: try again next time.
    }
    this.pollTimer = setTimeout(() => void this.poll(), POLL_MS);
  }
}
