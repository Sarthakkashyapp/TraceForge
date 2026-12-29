import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StartRequest, UsageLedger } from '../src/store/usage-ledger.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** What every UsageLedger must do. Memory and database run exactly these tests. */
export function testUsageLedger(name: string, open: () => Promise<UsageLedger>): void {
  describe(`${name} keeps the UsageLedger contract`, () => {
    // Shortly before midnight, because nothing may reset there. Only the date is replaced.
    beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-29T23:30:00Z') }));
    afterEach(() => void vi.useRealTimers());

    const start = (ownerId: string, limits: Partial<StartRequest> = {}): StartRequest => ({
      ownerId,
      maxPerUserPerHour: 100,
      maxPerHour: 100,
      maxPerDay: 100,
      geminiRequestsNeeded: 0,
      maxGeminiRequestsPerDay: 100,
      ...limits,
    });
    const reserve = (ledger: UsageLedger, caller = 'run_1', maxPerCaller = 100, maxPerDay = 100) =>
      ledger.reserveGeminiRequest({ caller, maxPerCaller, maxPerDay });

    it('limits each user for exactly one hour, and nobody else', async () => {
      const ledger = await open();
      const anna = start('anna', { maxPerUserPerHour: 2 });
      expect(await ledger.reserveStart(anna)).toBeNull();
      vi.advanceTimersByTime(40 * MINUTE);
      expect(await ledger.reserveStart(anna)).toBeNull();
      expect(await ledger.reserveStart(anna)).toEqual({ code: 'USER_HOURLY_LIMIT', retryAfterMs: 20 * MINUTE });
      expect(await ledger.reserveStart(start('ben', { maxPerUserPerHour: 2 }))).toBeNull();
      vi.advanceTimersByTime(20 * MINUTE - 1);
      expect(await ledger.reserveStart(anna)).toEqual({ code: 'USER_HOURLY_LIMIT', retryAfterMs: 1 });
      vi.advanceTimersByTime(1);
      expect(await ledger.reserveStart(anna)).toBeNull();
      expect(await ledger.reserveStart(anna)).toEqual({ code: 'USER_HOURLY_LIMIT', retryAfterMs: 40 * MINUTE });
    });

    it('limits all users together per hour and per day, across midnight', async () => {
      const ledger = await open();
      const limits = { maxPerHour: 2, maxPerDay: 3 };
      expect(await ledger.reserveStart(start('a', limits))).toBeNull();
      expect(await ledger.reserveStart(start('b', limits))).toBeNull();
      expect(await ledger.reserveStart(start('c', limits))).toEqual({ code: 'TOO_MANY_STARTS', retryAfterMs: HOUR });
      vi.advanceTimersByTime(HOUR);
      expect(await ledger.reserveStart(start('c', limits))).toBeNull();
      const refusal = { code: 'DAILY_LIMIT_REACHED', retryAfterMs: 23 * HOUR };
      expect(await ledger.reserveStart(start('d', limits))).toEqual(refusal);
      vi.advanceTimersByTime(23 * HOUR);
      expect(await ledger.reserveStart(start('d', limits))).toBeNull();
    });

    it('does not count a refused start', async () => {
      const ledger = await open();
      const request = start('a', { maxPerUserPerHour: 1 });
      await ledger.reserveStart(request);
      for (let i = 0; i < 5; i++) await ledger.reserveStart(request);
      vi.advanceTimersByTime(HOUR);
      expect(await ledger.reserveStart(request)).toBeNull();
    });

    it('starts nothing that the Gemini budget might not cover', async () => {
      const ledger = await open();
      const request = start('a', { geminiRequestsNeeded: 3, maxGeminiRequestsPerDay: 4 });
      await reserve(ledger);
      expect(await ledger.reserveStart(request)).toBeNull();
      await reserve(ledger);
      expect(await ledger.reserveStart(request)).toEqual({ code: 'DAILY_LIMIT_REACHED', retryAfterMs: null });
    });

    it('limits Gemini requests per run and per day', async () => {
      const ledger = await open();
      expect(await reserve(ledger, 'run_1', 2, 3)).toBe(true);
      expect(await reserve(ledger, 'run_1', 2, 3)).toBe(true);
      expect(await reserve(ledger, 'run_1', 2, 3)).toBe(false);
      expect(await reserve(ledger, 'run_2', 2, 3)).toBe(true);
      expect(await reserve(ledger, 'run_3', 2, 3)).toBe(false);
      vi.advanceTimersByTime(24 * HOUR - 1);
      expect(await reserve(ledger, 'run_3', 2, 3)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(await reserve(ledger, 'run_3', 2, 3)).toBe(true);
    });

    it('never gives the same last place to parallel starts', async () => {
      const ledger = await open();
      const limits = { maxPerHour: 5, maxPerUserPerHour: 2 };
      const starts = Array.from({ length: 24 }, (_, i) => ledger.reserveStart(start(`user_${i % 6}`, limits)));
      const answers = await Promise.all(starts);
      expect(answers.filter((answer) => answer === null)).toHaveLength(5);
    });

    it('never gives the same last Gemini request to parallel runs', async () => {
      const ledger = await open();
      const calls = Array.from({ length: 40 }, (_, i) => reserve(ledger, `run_${i % 4}`, 3, 10));
      const granted = (await Promise.all(calls)).flatMap((ok, i) => (ok ? [`run_${i % 4}`] : []));
      expect(granted).toHaveLength(10);
      for (const run of new Set(granted)) {
        expect(granted.filter((caller) => caller === run).length).toBeLessThanOrEqual(3);
      }
    });
  });
}
