import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Asker } from './ask.ts';

describe('Asker', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds a second question until the server will take it, and drops one overtaken', () => {
    const sent: number[] = [];
    const asker = new Asker<number>(
      (id) => sent.push(id) > 0,
      () => '',
      () => undefined,
    );
    asker.ask(1);
    asker.stop();
    asker.ask(2);
    asker.ask(3);
    expect(sent).toEqual([1]);
    vi.advanceTimersByTime(1_200);
    expect(sent).toEqual([1, 3]);
    asker.settle();
  });
});
