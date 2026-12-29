import { setTimeout as wait } from 'node:timers/promises';

/** Google allows 15 requests per minute on the free tier. This gives at most 14. */
export const GEMINI_MIN_INTERVAL_MS = 4_300;

/**
 * Keeps a minimum time between the starts of requests, in the order they were asked for.
 * Requests share a limit only if they share a pacer.
 */
export class RequestPacer {
  readonly minIntervalMs: number;
  #lastStart = -Infinity;
  #queue: Promise<void> = Promise.resolve();

  constructor(minIntervalMs: number) {
    // NaN would make every comparison false and silently remove the limit.
    if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0) {
      throw new RangeError('The interval must be a number of 0 or more.');
    }
    this.minIntervalMs = minIntervalMs;
  }

  /**
   * Resolves when the caller may start one request. If the signal is aborted, it rejects at
   * once, even behind other waiting requests, and the unused turn delays nobody.
   */
  waitForTurn(signal: AbortSignal): Promise<void> {
    const turn = this.#queue.then(() => this.#takeTurn(signal));
    this.#queue = turn.catch(() => {});

    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      turn.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  async #takeTurn(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    // A loop, because a timer can fire slightly early.
    for (;;) {
      const waitMs = this.#lastStart + this.minIntervalMs - performance.now();
      if (waitMs <= 0) break;
      await wait(Math.ceil(waitMs), undefined, { signal });
    }
    this.#lastStart = performance.now();
  }
}

/** Shared by every Gemini request in this process, because Google counts them per project. */
export const geminiPacer = new RequestPacer(GEMINI_MIN_INTERVAL_MS);
