import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import type { RunEvidence } from '../src/engine/investigation.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { createGeminiModel } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import { RunManager } from '../src/runs/run-manager.js';
import { BudgetedPacer } from '../src/runs/start-limits.js';
import { openDatabase } from '../src/store/database.js';
import { PrismaRunStore } from '../src/store/prisma-run-store.js';
import { PrismaUsageLedger } from '../src/store/prisma-usage-ledger.js';
import { planReply } from './approved-run.js';
import { FAKE_KEY, useFakeGemini } from './fake-gemini.js';
import { createOrder, payOrder, refund } from './helpers.js';
import { testRunStore } from './run-store-contract.js';
import { findTestDatabase, migrate } from './test-database.js';
import { testUsageLedger } from './usage-ledger-contract.js';

const url = findTestDatabase();
const at = '2026-12-29T10:00:00.000Z';

describe('the test database', () => {
  it('can never be the real one', () => {
    const real = 'postgresql://u:p@ep-real-1-pooler.neon.example/main?sslmode=require';
    const direct = 'postgresql://other:x@ep-real-1.neon.example/main';
    expect(() => findTestDatabase({ TEST_DATABASE_URL: direct, DATABASE_URL: real })).toThrow('real database');
    expect(() => findTestDatabase({ TEST_DATABASE_URL: real, DIRECT_URL: direct })).toThrow('real database');
    expect(findTestDatabase({ DATABASE_URL: real })).toBeUndefined();
  });
});

describe.skipIf(!url)('PostgreSQL', { timeout: 60_000 }, () => {
  let database: PrismaClient;
  beforeAll(() => {
    migrate(url!);
    database = openDatabase(url!);
  }, 120_000);
  afterAll(() => database?.$disconnect());

  const empty = () => database.$executeRaw`TRUNCATE users, gemini_requests RESTART IDENTITY CASCADE`;
  const openStore = async () => {
    await empty();
    return new PrismaRunStore(database);
  };
  /** A second backend with its own connections. */
  const connectAgain = () => {
    const other = openDatabase(url!);
    onTestFinished(() => other.$disconnect());
    return other;
  };
  const newRun = (id: string, ownerId = 'user_anna') => ({ id, ownerId, bugs: { duplicateRefund: true }, createdAt: at });

  testRunStore('PrismaRunStore', openStore);
  testUsageLedger('PrismaUsageLedger', async () => {
    await empty();
    return new PrismaUsageLedger(database);
  });

  it('keeps text that a JSON database column could refuse', async () => {
    const store = await openStore();
    await store.createRun(newRun('run_1'));
    const strange = 'zero \u0000, half \ud800, emoji 🧾, "quoted" \\ ₹';
    const evidence = { attempts: [], replays: [], proofs: [], strange } as unknown as RunEvidence;
    const lastEvent = { number: 1, at, event: { type: 'run_finished', status: 'failed', outcome: null } } as const;
    await store.finishRun('run_1', { status: 'failed', errorCode: strange.slice(8), report: null, evidence, lastEvent });
    expect(await store.getEvidence('run_1')).toEqual(evidence);
  });

  it('saves nothing of an event whose approval is refused', async () => {
    const store = await openStore();
    await store.createRun(newRun('run_1'));
    const event = (number: number) => ({ number, at, event: { type: 'fallback_proof' as const, ruleId: 'r' } });
    const record = { approvalId: 'a', status: 'approved' } as never;
    await store.addEvent('run_1', event(1), { status: 'running', approval: record });
    await expect(store.addEvent('run_1', event(2), { status: 'planning', approval: record })).rejects.toThrow();
    expect(await store.listEvents('run_1')).toHaveLength(1);
    expect(await store.getRun('run_1')).toMatchObject({ status: 'running' });
    await store.addEvent('run_1', event(2));
  });

  it('accepts an event number only once, also from two backends at the same time', async () => {
    const store = await openStore();
    const other = new PrismaRunStore(connectAgain());
    await store.createRun(newRun('run_1'));
    const event = { number: 1, at, event: { type: 'fallback_proof' as const, ruleId: 'r' } };
    const writes = Array.from({ length: 10 }, (_, i) => (i % 2 ? store : other).addEvent('run_1', event));
    const results = await Promise.allSettled(writes);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
  });

  it('holds the limits for two backends together', async () => {
    await empty();
    const ledgers = [new PrismaUsageLedger(database), new PrismaUsageLedger(connectAgain())];
    const requests = Array.from({ length: 60 }, (_, i) =>
      ledgers[i % 2]!.reserveGeminiRequest({ caller: `run_${i % 3}`, maxPerCaller: 28, maxPerDay: 25 }),
    );
    expect((await Promise.all(requests)).filter(Boolean)).toHaveLength(25);
    expect(await database.geminiRequest.count()).toBe(25);
  });

  it('ends unfinished runs after a restart, and touches no finished one', async () => {
    const store = await openStore();
    const event = (number: number) => ({ number, at, event: { type: 'fallback_proof' as const, ruleId: 'r' } });
    const record = (status: string) => ({ approvalId: 'a', status, decidedAt: null }) as never;
    for (const id of ['planning', 'waiting', 'running', 'done']) await store.createRun(newRun(id));
    await store.addEvent('waiting', event(1), { status: 'waiting_for_approval', approval: record('pending') });
    await store.addEvent('running', event(3), { status: 'running', approval: record('approved') });
    const lastEvent = { number: 1, at, event: { type: 'run_finished', status: 'completed', outcome: null } } as const;
    await store.finishRun('done', { status: 'completed', errorCode: null, report: null, evidence: null, lastEvent });
    const done = await store.getRun('done');

    const restarted = new PrismaRunStore(connectAgain());
    expect(await restarted.interruptUnfinishedRuns()).toBe(3);
    expect(await restarted.interruptUnfinishedRuns()).toBe(0);
    for (const [id, number, approval] of [
      ['planning', 1, null],
      ['waiting', 2, { status: 'cancelled', decidedAt: expect.any(String) }],
      ['running', 4, { status: 'approved' }],
    ] as const) {
      const run = await restarted.getRun(id);
      expect(run).toMatchObject({ status: 'failed', errorCode: 'RUN_INTERRUPTED', finishedAt: expect.any(String) });
      if (approval) expect(run!.approval).toMatchObject(approval);
      else expect(run!.approval).toBeNull();
      expect((await restarted.listEvents(id)).at(-1)).toMatchObject({
        number,
        event: { type: 'run_finished', status: 'failed', outcome: null },
      });
      // The stopped backend may still be alive for a moment. It can no longer write.
      await expect(store.addEvent(id, event(9))).rejects.toThrow();
    }
    expect(await restarted.getRun('done')).toEqual(done);
  });

  /** Runs one approved investigation with a fake Gemini. Call `finished` for its end. */
  const investigate = async (store: PrismaRunStore, saveRetryDelaysMs?: number[]) => {
    const ledger = new PrismaUsageLedger(database);
    const { requests } = useFakeGemini([
      planReply(),
      { calls: [createOrder, payOrder, refund(400), refund(700)].map((step) => ['execute_request', step]) },
      { calls: [['minimize_failure', { ruleId: REFUND_WITHIN_PAYMENT.id }]] },
    ]);
    onTestFinished(() => void vi.unstubAllGlobals());
    const manager = new RunManager({
      store,
      ledger,
      createModel: (caller) =>
        createGeminiModel({
          apiKey: FAKE_KEY,
          model: 'gemini-test',
          pacer: new BudgetedPacer({ ledger, caller, shared: new RequestPacer(0) }),
        }),
      startShop: (bugs) => startSandbox(bugs),
      ...(saveRetryDelaysMs && { saveRetryDelaysMs }),
    });
    const id = await manager.start({ duplicateRefund: true }, { ownerId: 'user_anna', visitor: '198.51.100.77' });
    const approval = await vi.waitFor(
      async () => {
        const run = await store.getRun(id);
        expect(run!.status).toBe('waiting_for_approval');
        return run!.approval!;
      },
      { timeout: 20_000 },
    );
    const { approvalId, fingerprint } = approval;
    return {
      id,
      requests,
      approve: () => {
        const answer = { runId: id, approvalId, fingerprint, decision: 'approve' };
        expect(manager.decide(id, answer)).toMatchObject({ ok: true });
      },
      finished: () => manager.finished(id),
    };
  };
  const countRows = async (runId: string) => ({
    ends: (await new PrismaRunStore(database).listEvents(runId)).filter(({ event }) => event.type === 'run_finished').length,
    reports: await database.runReport.count({ where: { runId } }),
    evidence: await database.runEvidence.count({ where: { runId } }),
  });

  it('saves the result after a failed final save, without a restart', async () => {
    const store = await openStore();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => errors.mockRestore());
    const run = await investigate(store, Array.from({ length: 200 }, () => 100));
    // The last table that the final save writes to. Everything before it must be undone.
    await database.$executeRaw`ALTER TABLE run_evidence RENAME TO run_evidence_away`;
    try {
      run.approve();
      await vi.waitFor(() => expect(JSON.stringify(errors.mock.calls)).toContain('attempt 2'), { timeout: 30_000 });
      expect(await store.getRun(run.id)).toMatchObject({ status: 'running', finishedAt: null, report: null });
      expect((await store.listEvents(run.id)).some(({ event }) => event.type === 'run_finished')).toBe(false);
    } finally {
      await database.$executeRaw`ALTER TABLE run_evidence_away RENAME TO run_evidence`;
    }
    await run.finished();
    expect(await store.getRun(run.id)).toMatchObject({ status: 'completed', report: { outcome: 'bug_verified' } });
    expect(await countRows(run.id)).toEqual({ ends: 1, reports: 1, evidence: 1 });
    expect(await store.interruptUnfinishedRuns()).toBe(0);
  });

  it('does not save a result twice if only the answer was lost', async () => {
    const store = await openStore();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => errors.mockRestore());
    const save = store.finishRun.bind(store);
    const finishRun = vi.spyOn(store, 'finishRun').mockImplementation(async (...args) => {
      await save(...args);
      throw new Error('connection lost');
    });
    const run = await investigate(store, [1, 1]);
    run.approve();
    await run.finished();
    expect(finishRun).toHaveBeenCalledTimes(1);
    expect(await countRows(run.id)).toEqual({ ends: 1, reports: 1, evidence: 1 });
  });

  it('keeps a whole investigation with its 3/3 proof for the next backend', async () => {
    const { id, requests, approve, finished } = await investigate(await openStore());
    approve();
    await finished();

    const next = new PrismaRunStore(connectAgain());
    const run = await next.getRun(id);
    expect(run).toMatchObject({
      ownerId: 'user_anna',
      status: 'completed',
      approval: { status: 'approved' },
      report: { outcome: 'bug_verified' },
    });
    const [finding] = run!.report!.findings;
    expect(finding).toMatchObject({ level: 'verified', proof: { verification: { reproduced: 3, separateCopies: 3 } } });
    const events = await next.listEvents(id);
    expect(events.map(({ number }) => number)).toEqual(events.map((_, index) => index + 1));
    expect(events.at(-1)!.event.type).toBe('run_finished');
    expect((await next.getEvidence(id))!.attempts.length).toBeGreaterThan(0);
    expect(await next.interruptUnfinishedRuns()).toBe(0);

    // Every request was counted, and the visitor's address was saved nowhere.
    expect(await database.geminiRequest.count({ where: { caller: id } })).toBe(requests.length);
    expect(await database.runStart.count({ where: { ownerId: 'user_anna' } })).toBe(1);
    const tables = await Promise.all([
      database.user.findMany(),
      database.run.findMany({ omit: { sequence: true } }),
      database.runEvent.findMany(),
      database.approval.findMany(),
      database.runReport.findMany(),
      database.runEvidence.findMany(),
    ]);
    expect(JSON.stringify(tables)).not.toContain('198.51.100.77');
  });
});
