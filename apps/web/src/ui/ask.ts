// One question to the live server at a time (docs/SPEC.md §11): on the live
// socket, or over HTTP when the socket is down or has not answered.

/** No answer on the socket this soon: ask over HTTP instead. */
const SOCKET_WAIT_MS = 5_000;
/** The server ignores questions closer together than a second: a quick second tap waits. */
const SPACING_MS = 1_100;

export class Asker<Id> {
  private readonly send: (id: Id) => boolean;
  private readonly url: (id: Id) => string;
  private readonly answer: (body: unknown, id: Id) => void;
  private askedAt = 0;
  private sentAt = 0;
  private waiting: ReturnType<typeof setTimeout> | undefined;
  private abort: AbortController | null = null;

  /** `answer` gets the HTTP answer's body, or null when it failed. */
  constructor(
    send: (id: Id) => boolean,
    url: (id: Id) => string,
    answer: (body: unknown, id: Id) => void,
  ) {
    this.send = send;
    this.url = url;
    this.answer = answer;
  }

  ask(id: Id): void {
    this.settle();
    this.askedAt = Date.now();
    const early = this.sentAt + SPACING_MS - Date.now();
    if (early > 0)
      this.waiting = setTimeout(() => {
        this.go(id);
      }, early);
    else this.go(id);
  }

  private go(id: Id): void {
    this.sentAt = Date.now();
    if (this.send(id)) this.waiting = setTimeout(() => void this.fetch(id), SOCKET_WAIT_MS);
    else void this.fetch(id);
  }

  /** Milliseconds since the last question. */
  age(): number {
    return Date.now() - this.askedAt;
  }

  /** The socket answered: nothing more to wait for. */
  settle(): void {
    clearTimeout(this.waiting);
    this.abort?.abort();
    this.abort = null;
  }

  stop(): void {
    this.settle();
    this.askedAt = 0;
  }

  private async fetch(id: Id): Promise<void> {
    const ctrl = new AbortController();
    this.abort = ctrl;
    let body: unknown = null;
    try {
      const res = await fetch(this.url(id), { signal: ctrl.signal });
      if (res.ok) body = await res.json();
    } catch (error) {
      if (!ctrl.signal.aborted) console.warn('live times unavailable', error);
    }
    if (!ctrl.signal.aborted) this.answer(body, id);
  }
}
