import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGeminiModel, generateText, type AskModel } from '../src/llm/gemini.js';
import { GEMINI_MIN_INTERVAL_MS, geminiPacer, RequestPacer } from '../src/llm/request-pacer.js';

const INTERVAL = 200;
const never = new AbortController().signal;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const gaps = (times: number[]) => times.slice(1).map((time, index) => time - times[index]!);
/** The test reads the clock slightly later than the pacer, so a few milliseconds may be missing. */
const expectPaced = (times: number[]) => {
  for (const gap of gaps(times)) expect(gap).toBeGreaterThanOrEqual(INTERVAL - 5);
};

describe('the pacer', () => {
  it('lets the first request start at once and spaces the rest, in order', async () => {
    const pacer = new RequestPacer(INTERVAL);
    const order: number[] = [];
    const times: number[] = [];
    const askedAt = performance.now();
    await Promise.all(
      [1, 2, 3, 4].map(async (number) => {
        await pacer.waitForTurn(never);
        order.push(number);
        times.push(performance.now());
      }),
    );
    expect(times[0]! - askedAt).toBeLessThan(INTERVAL / 2);
    expect(order).toEqual([1, 2, 3, 4]);
    // The pacer reads the clock just before the caller does, so allow for that.
    for (const gap of gaps(times)) expect(gap).toBeGreaterThanOrEqual(INTERVAL - 5);
  });

  it('does not wait when enough time has already passed', async () => {
    const pacer = new RequestPacer(INTERVAL);
    await pacer.waitForTurn(never);
    await wait(INTERVAL + 20);
    const askedAt = performance.now();
    await pacer.waitForTurn(never);
    expect(performance.now() - askedAt).toBeLessThan(INTERVAL / 2);
  });

  it('rejects at once when cancelled, even behind others, and gives the turn to the next', async () => {
    const pacer = new RequestPacer(600);
    await pacer.waitForTurn(never);
    const startedAt = performance.now();
    const second = pacer.waitForTurn(never);
    const cancelled = new AbortController();
    const third = pacer.waitForTurn(cancelled.signal);
    const fourth = pacer.waitForTurn(never);
    setTimeout(() => cancelled.abort(new Error('stop')), 20);

    await expect(third).rejects.toThrow('stop');
    expect(performance.now() - startedAt).toBeLessThan(500);
    await second;
    await fourth;
    // Two intervals, not three: the cancelled request used no turn.
    expect(performance.now() - startedAt).toBeLessThan(1_700);
  });

  it('frees the turn when the request that is next in line is cancelled', async () => {
    const pacer = new RequestPacer(600);
    await pacer.waitForTurn(never);
    const startedAt = performance.now();
    const next = pacer.waitForTurn(AbortSignal.timeout(50));
    const following = pacer.waitForTurn(never);
    await expect(next).rejects.toThrow();
    await following;
    expect(performance.now() - startedAt).toBeLessThan(1_100);
  });

  it('refuses a caller that is already cancelled, without using a turn', async () => {
    const pacer = new RequestPacer(300);
    await expect(pacer.waitForTurn(AbortSignal.abort(new Error('stop')))).rejects.toThrow('stop');
    const askedAt = performance.now();
    await pacer.waitForTurn(never);
    expect(performance.now() - askedAt).toBeLessThan(150);
  });

  it.each([Number.NaN, -1, Infinity])('does not accept %s as an interval', (interval) => {
    expect(() => new RequestPacer(interval)).toThrow(RangeError);
  });
});

describe('Gemini requests', () => {
  const done = {
    status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Done.' }] }],
    usage: { total_tokens: 1 },
  };
  /** Answers with these statuses in turn, then 200, and records when each request started. */
  function useGemini(statuses: number[] = []) {
    const times: number[] = [];
    vi.stubGlobal('fetch', async () => {
      times.push(performance.now());
      const status = statuses.shift() ?? 200;
      const error = { code: 'rate_limit_exceeded', message: '' };
      return status === 200 ? Response.json(done) : Response.json({ error }, { status });
    });
    return times;
  }
  const ask = (model: AskModel, signal = never) =>
    model({ instructions: '', conversation: [], tools: [], signal });
  const settings = { apiKey: 'fake', model: 'gemini-test', retryDelayMs: 1, rateLimitDelayMs: 1 };

  it('start at least 4.3 seconds apart, which stays under 15 per minute', () => {
    expect(GEMINI_MIN_INTERVAL_MS).toBe(4_300);
    expect(geminiPacer.minIntervalMs).toBe(4_300);
    expect(1 + Math.floor(60_000 / GEMINI_MIN_INTERVAL_MS)).toBeLessThan(15);
  });

  it('use one shared pacer unless a test replaces it', async () => {
    const turn = vi.spyOn(geminiPacer, 'waitForTurn').mockResolvedValue();
    useGemini();
    await ask(createGeminiModel(settings));
    await ask(createGeminiModel(settings));
    await generateText({ apiKey: 'fake', model: 'gemini-test', prompt: 'hi', timeoutMs: 1_000 });
    expect(turn).toHaveBeenCalledTimes(3);
  });

  it('are paced across two runs at the same time', async () => {
    const pacer = new RequestPacer(INTERVAL);
    const times = useGemini();
    const runs = [createGeminiModel({ ...settings, pacer }), createGeminiModel({ ...settings, pacer })];
    await Promise.all([ask(runs[0]!), ask(runs[1]!), ask(runs[0]!), ask(runs[1]!)]);
    expect(times).toHaveLength(4);
    expectPaced(times);
  });

  it.each([429, 503])('are paced when they are retries after a %i', async (status) => {
    const times = useGemini([status, status, status]);
    await ask(createGeminiModel({ ...settings, pacer: new RequestPacer(INTERVAL) }));
    expect(times).toHaveLength(4);
    expectPaced(times);
  });

  it('are not sent when cancelled while waiting for a turn', async () => {
    const pacer = new RequestPacer(10_000);
    const times = useGemini();
    const model = createGeminiModel({ ...settings, pacer });
    await ask(model);
    const startedAt = performance.now();
    await expect(ask(model, AbortSignal.timeout(50))).rejects.toThrow();
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(times).toHaveLength(1);
  });

  it('do not lose answer time to the wait for a turn', async () => {
    const times = useGemini();
    // The wait is longer than the time allowed for one answer.
    const model = createGeminiModel({ ...settings, pacer: new RequestPacer(300), timeoutMs: 150 });
    await ask(model);
    await expect(ask(model)).resolves.toMatchObject({ text: 'Done.' });
    expect(times).toHaveLength(2);
  });
});
