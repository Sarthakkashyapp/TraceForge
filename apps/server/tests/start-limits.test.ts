import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGeminiModel, userStep } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import {
  BudgetedPacer,
  MAX_GEMINI_REQUESTS_PER_RUN,
  RunLimitError,
  StartLimits,
  type StartLimitOptions,
} from '../src/runs/start-limits.js';
import { InMemoryUsageLedger } from '../src/store/usage-ledger.js';
import { FAKE_KEY, useFakeGemini } from './fake-gemini.js';
import { testUsageLedger } from './usage-ledger-contract.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

testUsageLedger('InMemoryUsageLedger', async () => new InMemoryUsageLedger());

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-29T23:30:00Z') }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Tries to start a run. Returns "ok" or why not. "quick" also ends the run at once. */
function useLimits(options?: Partial<StartLimitOptions>, ledger = new InMemoryUsageLedger()) {
  const limits = new StartLimits(ledger, options);
  const attempt = (ownerId: string, visitor = `address of ${ownerId}`) =>
    limits.take({ ownerId, visitor }).then(
      (free) => ({ free, code: 'ok', retryAfterMs: null as number | null }),
      (error: unknown) => {
        if (!(error instanceof RunLimitError)) throw error;
        return { free: () => {}, code: error.code, retryAfterMs: error.retryAfterMs };
      },
    );
  const quick = async (ownerId: string, visitor?: string) => {
    const { free, code } = await attempt(ownerId, visitor);
    free();
    return code;
  };
  return { attempt, quick, ledger };
}

describe('start limits', () => {
  it('has these limits by default', async () => {
    const active = useLimits();
    const codes = [];
    for (const user of ['a', 'a', 'a', 'b', 'c']) codes.push((await active.attempt(user)).code);
    expect(codes).toEqual(['ok', 'ok', 'USER_ACTIVE_LIMIT', 'ok', 'TOO_MANY_ACTIVE_RUNS']);

    const { quick } = useLimits();
    for (let i = 0; i < 6; i++) expect(await quick('a', `address ${i}`)).toBe('ok');
    expect(await quick('a', 'another address')).toBe('USER_HOURLY_LIMIT');
    for (let i = 0; i < 14; i++) expect(await quick(`v${i}`)).toBe('ok');
    expect(await quick('new')).toBe('TOO_MANY_STARTS');
    vi.advanceTimersByTime(HOUR);
    for (let i = 0; i < 10; i++) expect(await quick(`w${i}`)).toBe('ok');
    expect(await quick('new')).toBe('DAILY_LIMIT_REACHED');
  });

  it('slows down one address with many accounts', async () => {
    const active = useLimits();
    const codes = [];
    for (const user of ['a', 'b', 'c']) codes.push((await active.attempt(user, 'home')).code);
    expect(codes).toEqual(['ok', 'ok', 'VISITOR_ACTIVE_LIMIT']);

    const { attempt, quick } = useLimits();
    for (let i = 0; i < 6; i++) expect(await quick(`user_${i}`, 'home')).toBe('ok');
    expect(await attempt('user_7', 'home')).toMatchObject({ code: 'VISITOR_HOURLY_LIMIT', retryAfterMs: HOUR });
    vi.advanceTimersByTime(HOUR);
    expect(await quick('user_7', 'home')).toBe('ok');
  });

  it('gives parallel starts no extra place', async () => {
    const { attempt } = useLimits();
    const answers = await Promise.all(Array.from({ length: 10 }, () => attempt('a')));
    expect(answers.filter(({ code }) => code === 'ok')).toHaveLength(2);
    const { attempt: other } = useLimits();
    const many = await Promise.all(Array.from({ length: 10 }, (_, i) => other(`user_${i}`)));
    expect(many.filter(({ code }) => code === 'ok')).toHaveLength(3);
  });

  it('gives the places back if the ledger refuses or fails', async () => {
    const { attempt, ledger } = useLimits({ maxActiveRuns: 1, maxStartsPerHourPerVisitor: 1 });
    const reserveStart = vi.spyOn(ledger, 'reserveStart');
    reserveStart.mockResolvedValueOnce({ code: 'DAILY_LIMIT_REACHED', retryAfterMs: 5 });
    expect(await attempt('a')).toMatchObject({ code: 'DAILY_LIMIT_REACHED', retryAfterMs: 5 });
    reserveStart.mockRejectedValueOnce(new Error('no database'));
    await expect(attempt('a')).rejects.toThrow('no database');
    expect((await attempt('a')).code).toBe('ok');
  });

  it('frees an active place once, even if it is freed twice', async () => {
    const { attempt } = useLimits({ maxActivePerUser: 2 });
    const first = await attempt('a');
    await attempt('a');
    first.free();
    first.free();
    expect((await attempt('a')).code).toBe('ok');
    expect((await attempt('a')).code).toBe('USER_ACTIVE_LIMIT');
  });

  it('keeps enough Gemini requests for the active runs before another one starts', async () => {
    const { attempt } = useLimits({ maxGeminiRequestsPerDay: 2 * MAX_GEMINI_REQUESTS_PER_RUN });
    const { free } = await attempt('a');
    expect((await attempt('b')).code).toBe('ok');
    expect((await attempt('c')).code).toBe('DAILY_LIMIT_REACHED');
    free();
    expect((await attempt('c')).code).toBe('ok');
  });
});

describe('Gemini request budget', () => {
  const signal = new AbortController().signal;
  const useBudget = (maxPerDay: number, replies: Parameters<typeof useFakeGemini>[0]) => {
    const { requests } = useFakeGemini(replies);
    const ledger = new InMemoryUsageLedger();
    let runs = 0;
    const createAsk = (maxRequests?: number) => {
      const shared = new RequestPacer(0);
      const pacer = new BudgetedPacer({ ledger, caller: `run_${++runs}`, maxRequests, maxPerDay, shared });
      const askModel = createGeminiModel({ apiKey: FAKE_KEY, model: 'gemini-test', pacer, retryDelayMs: 1 });
      return () =>
        askModel({ instructions: 'x', conversation: [userStep('x')], tools: [], signal }).then(
          () => 'ok',
          ({ code }) => code,
        );
    };
    return { ledger, createAsk, requests };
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
    const { createAsk, requests } = useBudget(5, answers(20));
    const results = await Promise.all(Array.from({ length: 20 }, () => createAsk()()));
    expect(results.filter((result) => result === 'ok')).toHaveLength(5);
    expect(requests).toHaveLength(5);
  });

  it('counts failed requests and retries, because Google may count them too', async () => {
    const { createAsk, requests } = useBudget(2, [503, 503, ...answers(1)]);
    expect(await createAsk()()).toBe('GEMINI_QUOTA_EXHAUSTED');
    expect(requests).toHaveLength(2);
  });

  it('sends nothing if the reservation fails', async () => {
    const { createAsk, requests, ledger } = useBudget(5, answers(1));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(ledger, 'reserveGeminiRequest').mockRejectedValue(new Error('no database'));
    expect(await createAsk()()).toBe('GEMINI_UNREACHABLE');
    expect(requests).toHaveLength(0);
    expect(logged).toHaveBeenCalledOnce();
  });

  it('keeps the time between requests, however slow the ledger is', async () => {
    const ledger = new InMemoryUsageLedger();
    const delays = [150, 0, 80, 0];
    vi.spyOn(ledger, 'reserveGeminiRequest').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, delays.shift()));
      return true;
    });
    const pacer = new BudgetedPacer({ ledger, caller: 'run_1', shared: new RequestPacer(100) });
    const times: number[] = [];
    await Promise.all([1, 2, 3, 4].map(() => pacer.waitForTurn(signal).then(() => times.push(performance.now()))));
    times.slice(1).forEach((time, i) => expect(time - times[i]!).toBeGreaterThanOrEqual(95));
  });
});
