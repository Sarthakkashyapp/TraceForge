import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGeminiModel, userStep } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import {
  GeminiBudget,
  MAX_GEMINI_REQUESTS_PER_RUN,
  RunLimitError,
  StartLimits,
  type StartLimitOptions,
} from '../src/runs/start-limits.js';
import { FAKE_KEY, useFakeGemini } from './fake-gemini.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-29T23:30:00Z') }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Tries to start a run. Returns "ok" or why not, and ends the run at once unless told otherwise. */
function useLimits(options?: Partial<StartLimitOptions>) {
  const limits = new StartLimits(options);
  const attempt = (visitor: string) => {
    try {
      return { free: limits.take(visitor), code: 'ok', retryAfterMs: null };
    } catch (error) {
      if (!(error instanceof RunLimitError)) throw error;
      return { free: () => {}, code: error.code, retryAfterMs: error.retryAfterMs };
    }
  };
  const quick = (visitor: string) => {
    const { free, code } = attempt(visitor);
    free();
    return code;
  };
  return { attempt, quick };
}

describe('start limits', () => {
  it('has these limits by default', () => {
    const active = useLimits();
    expect(['a', 'a', 'a', 'b', 'c'].map((visitor) => active.attempt(visitor).code)).toEqual([
      'ok', 'ok', 'VISITOR_ACTIVE_LIMIT', 'ok', 'TOO_MANY_ACTIVE_RUNS',
    ]);

    const { quick } = useLimits();
    for (let i = 0; i < 6; i++) expect(quick('a')).toBe('ok');
    expect(quick('a')).toBe('VISITOR_HOURLY_LIMIT');
    for (let i = 0; i < 14; i++) expect(quick(`v${i}`)).toBe('ok');
    expect(quick('new')).toBe('TOO_MANY_STARTS');
    vi.advanceTimersByTime(HOUR);
    for (let i = 0; i < 10; i++) expect(quick(`w${i}`)).toBe('ok');
    expect(quick('new')).toBe('DAILY_LIMIT_REACHED');
  });

  it('frees a visitor place exactly one hour after the start, not at the full hour', () => {
    const { attempt, quick } = useLimits({ maxStartsPerHourPerVisitor: 2 });
    quick('a');
    vi.advanceTimersByTime(40 * MINUTE);
    quick('a');
    expect(attempt('a')).toMatchObject({ code: 'VISITOR_HOURLY_LIMIT', retryAfterMs: 20 * MINUTE });
    vi.advanceTimersByTime(20 * MINUTE - 1);
    expect(quick('a')).toBe('VISITOR_HOURLY_LIMIT');
    vi.advanceTimersByTime(1);
    expect(quick('a')).toBe('ok');
    // Only the oldest start had expired, so only one place was free.
    expect(attempt('a')).toMatchObject({ code: 'VISITOR_HOURLY_LIMIT', retryAfterMs: 40 * MINUTE });
  });

  it('keeps the daily limit across midnight and frees it after 24 hours', () => {
    const { attempt, quick } = useLimits({ maxStartsPerDay: 2 });
    quick('a');
    vi.advanceTimersByTime(HOUR);
    quick('b');
    expect(attempt('c')).toMatchObject({ code: 'DAILY_LIMIT_REACHED', retryAfterMs: 23 * HOUR });
    vi.advanceTimersByTime(23 * HOUR - 1);
    expect(quick('c')).toBe('DAILY_LIMIT_REACHED');
    vi.advanceTimersByTime(1);
    expect(quick('c')).toBe('ok');
    expect(quick('d')).toBe('DAILY_LIMIT_REACHED');
  });

  it('does not count refused attempts, so asking again does not extend the wait', () => {
    const { quick } = useLimits({ maxStartsPerHourPerVisitor: 1 });
    quick('a');
    for (let i = 0; i < 50; i++) quick('a');
    vi.advanceTimersByTime(HOUR);
    expect(quick('a')).toBe('ok');
  });

  it('frees an active place once, even if it is freed twice', () => {
    const { attempt } = useLimits({ maxActivePerVisitor: 2 });
    const first = attempt('a');
    attempt('a');
    first.free();
    first.free();
    expect(attempt('a').code).toBe('ok');
    expect(attempt('a').code).toBe('VISITOR_ACTIVE_LIMIT');
  });
});

describe('Gemini request budget', () => {
  const signal = new AbortController().signal;
  const useBudget = (max: number, replies: Parameters<typeof useFakeGemini>[0]) => {
    const { requests } = useFakeGemini(replies);
    const budget = new GeminiBudget(max, new RequestPacer(0));
    const createAsk = (maxRequests?: number) => {
      const pacer = budget.createPacer(maxRequests);
      const askModel = createGeminiModel({ apiKey: FAKE_KEY, model: 'gemini-test', pacer, retryDelayMs: 1 });
      return () =>
        askModel({ instructions: 'x', conversation: [userStep('x')], tools: [], signal }).then(
          () => 'ok',
          ({ code }) => code,
        );
    };
    return { budget, createAsk, requests };
  };
  const answers = (count: number) => Array.from({ length: count }, () => 'Done.');

  it('covers the longest run that the agent allows', () => {
    expect(MAX_GEMINI_REQUESTS_PER_RUN).toBe(28);
  });

  it('stops one run at its own cap, and leaves the rest to others', async () => {
    const { createAsk, requests } = useBudget(10, answers(3));
    const first = createAsk(2);
    expect([await first(), await first(), await first()]).toEqual(['ok', 'ok', 'GEMINI_QUOTA_EXHAUSTED']);
    expect(await createAsk(2)()).toBe('ok');
    expect(requests).toHaveLength(3);
  });

  it('is shared by parallel runs and never sends one request too many', async () => {
    const { createAsk, requests, budget } = useBudget(5, answers(20));
    const results = await Promise.all(Array.from({ length: 20 }, () => createAsk()()));
    expect(results.filter((result) => result === 'ok')).toHaveLength(5);
    expect(requests).toHaveLength(5);
    expect(budget.left()).toBe(0);
  });

  it('counts failed requests and retries, because Google may count them too', async () => {
    const { createAsk, requests, budget } = useBudget(2, [503, 503, ...answers(1)]);
    expect(await createAsk()()).toBe('GEMINI_QUOTA_EXHAUSTED');
    expect(requests).toHaveLength(2);
    expect(budget.left()).toBe(0);
  });

  it('frees a request 24 hours after it was sent', async () => {
    const { createAsk } = useBudget(1, answers(2));
    const ask = createAsk();
    expect(await ask()).toBe('ok');
    vi.advanceTimersByTime(24 * HOUR - 1);
    expect(await ask()).toBe('GEMINI_QUOTA_EXHAUSTED');
    vi.advanceTimersByTime(1);
    expect(await ask()).toBe('ok');
  });

  it('does not count a request that was cancelled while it waited for its turn', async () => {
    const budget = new GeminiBudget(5, new RequestPacer(60_000));
    const pacer = budget.createPacer();
    await pacer.waitForTurn(signal);
    const controller = new AbortController();
    const waiting = pacer.waitForTurn(controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow();
    expect(budget.left()).toBe(4);
  });

  it('keeps enough for the active runs before another one starts', () => {
    const limits = new StartLimits({}, new GeminiBudget(2 * MAX_GEMINI_REQUESTS_PER_RUN));
    const free = limits.take('a');
    limits.take('b');
    expect(() => limits.take('c')).toThrow('DAILY_LIMIT_REACHED');
    free();
    expect(() => limits.take('c')).not.toThrow();
  });
});
