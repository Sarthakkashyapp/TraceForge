import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { createGeminiModel } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import type { ApprovalRequest } from '../src/policy/approval-gate.js';
import { RunManager, type RunManagerOptions } from '../src/runs/run-manager.js';
import { InMemoryRunStore } from '../src/store/in-memory-run-store.js';
import { InMemoryUsageLedger } from '../src/store/usage-ledger.js';
import type { StoredEvent } from '../src/store/run-store.js';
import { answerTo, planReply, validPlan } from './approved-run.js';
import { FAKE_KEY, PRIVATE_THOUGHT, useFakeGemini, type FakeReply } from './fake-gemini.js';
import { createOrder, payOrder, refund } from './helpers.js';

const starter = { ownerId: 'user_1', visitor: 'visitor' };

const refundTwice: FakeReply = {
  calls: [createOrder, payOrder, refund(400), refund(700)].map((step) => ['execute_request', step]),
};
const minimize: FakeReply = { calls: [['minimize_failure', { ruleId: REFUND_WITHIN_PAYMENT.id }]] };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Fails chosen writes, like a database that is not reachable. */
class FailingStore extends InMemoryRunStore {
  failCreate = false;
  failFinish = false;
  failEvent: string | null = null;
  override async createRun(...args: Parameters<InMemoryRunStore['createRun']>) {
    if (this.failCreate) throw new Error('no database');
    return super.createRun(...args);
  }
  override async addEvent(...args: Parameters<InMemoryRunStore['addEvent']>) {
    if (args[1].event.type === this.failEvent) throw new Error('no database');
    return super.addEvent(...args);
  }
  override async finishRun(...args: Parameters<InMemoryRunStore['finishRun']>) {
    if (this.failFinish) throw new Error('no database');
    return super.finishRun(...args);
  }
}

function useManager(replies: FakeReply[], limits: RunManagerOptions['limits'] = {}) {
  const gemini = useFakeGemini(replies);
  const store = new FailingStore();
  const shops = { started: 0, open: 0, statusAtFirst: '' };
  const manager = new RunManager({
    ledger: new InMemoryUsageLedger(),
    store,
    createModel: () =>
      createGeminiModel({ apiKey: FAKE_KEY, model: 'gemini-test', pacer: new RequestPacer(0), retryDelayMs: 1 }),
    startShop: async (bugs) => {
      const [run] = await store.listRuns(1);
      if (shops.started === 0) shops.statusAtFirst = run!.status;
      shops.started += 1;
      shops.open += 1;
      const shop = await startSandbox(bugs);
      return { ...shop, close: async () => { shops.open -= 1; await shop.close(); } };
    },
    limits,
  });
  const waiting = (id: string) =>
    vi.waitFor(async () => {
      const run = await store.getRun(id);
      expect(run?.status).toBe('waiting_for_approval');
      return run!.approval as ApprovalRequest;
    });
  /** Reads the request from the store, as the API will do. */
  const answer = async (id: string, decision: 'approve' | 'reject') =>
    manager.decide(id, answerTo(await waiting(id), decision));
  return { manager, store, shops, waiting, answer, ...gemini };
}
const typesOf = (events: StoredEvent[]) => events.map(({ event }) => event.type);

describe('a run and its history', () => {
  it('saves the plan, approval, events, evidence and the proved bug', async () => {
    const { manager, store, shops, answer, requests } = useManager([planReply(), refundTwice, minimize]);
    const id = await manager.start({ duplicateRefund: true }, starter);
    const request = await vi.waitFor(async () => {
      const run = await store.getRun(id);
      expect(run).toMatchObject({ status: 'waiting_for_approval', approval: { status: 'pending' } });
      return run!.approval!;
    });
    expect(request).toMatchObject({ runId: id, plan: validPlan, decidedAt: null });
    expect(shops.started).toBe(0);

    expect(await answer(id, 'approve')).toEqual({ ok: true, status: 'approved' });
    await manager.finished(id);

    const run = (await store.getRun(id))!;
    expect(run).toMatchObject({
      id,
      bugs: { duplicateRefund: true },
      status: 'completed',
      errorCode: null,
      approval: { status: 'approved', fingerprint: request.fingerprint, decidedAt: expect.any(String) },
      report: {
        outcome: 'bug_verified',
        findings: [{ level: 'verified', proof: { minimization: 'one_minimal', verification: { reproduced: 3, separateCopies: 3 } } }],
      },
    });
    // The saved approval and the one in the report are the same record.
    expect(run.report!.approval).toEqual(run.approval);

    const events = await store.listEvents(id);
    expect(events.map(({ number }) => number)).toEqual(events.map((_, index) => index + 1));
    expect(typesOf(events)).toEqual([
      'decision', 'approval_requested', 'approval_decided',
      'decision', 'tool', 'tool', 'tool', 'tool',
      'decision', 'tool', 'stopped', 'run_finished',
    ]);
    expect(events.at(-1)!.event).toEqual({ type: 'run_finished', status: 'completed', outcome: 'bug_verified' });

    const evidence = (await store.getEvidence(id))!;
    expect(evidence.attempts.map(({ record }) => record?.response.status)).toEqual([201, 201, 201, 201]);
    // 1 reproduction, 4 removals and 3 final replays, with every request of each.
    expect(evidence.proofs[0]!.proof.replays).toHaveLength(8);
    expect(evidence.proofs[0]!.proof.replays.at(-1)!.history).toHaveLength(4);
    expect(shops).toMatchObject({ started: 9, open: 0 });

    // Neither the key nor private reasoning is saved, and Gemini never learns about the switch.
    const saved = JSON.stringify([run, events, evidence]);
    expect(saved).not.toContain(FAKE_KEY);
    expect(saved).not.toContain(PRIVATE_THOUGHT);
    expect(JSON.stringify(requests)).not.toMatch(/duplicateRefund|"bugs"/);
  });

  it('reports no bug when the bug is off', async () => {
    const { manager, store, answer } = useManager([planReply(), refundTwice, 'Done.']);
    const id = await manager.start({ duplicateRefund: false }, starter);
    await answer(id, 'approve');
    await manager.finished(id);
    expect(await store.getRun(id)).toMatchObject({
      status: 'completed',
      report: { outcome: 'no_violation_found', findings: [] },
    });
  });

  it('keeps two runs apart', async () => {
    const { manager, store, waiting } = useManager([planReply(), planReply()]);
    const first = await manager.start({ duplicateRefund: true }, starter);
    const firstRequest = await waiting(first);
    const second = await manager.start({ duplicateRefund: false }, starter);
    const secondRequest = await waiting(second);
    expect(manager.decide(second, answerTo(firstRequest))).toMatchObject({ code: 'WRONG_APPROVAL' });
    manager.decide(first, answerTo(firstRequest, 'reject'));
    manager.decide(second, answerTo(secondRequest, 'reject'));
    await Promise.all([manager.finished(first), manager.finished(second)]);
    expect((await store.listRuns(10)).map(({ id }) => id)).toEqual([second, first]);
    expect(typesOf(await store.listEvents(first))).toEqual(typesOf(await store.listEvents(second)));
  });
});

describe('runs that end without a test', () => {
  it.each([
    ['rejected', 'plan_rejected', 'completed'],
    ['expired', 'approval_expired', 'completed'],
    ['cancelled', 'cancelled', 'cancelled'],
  ] as const)('saves that the plan was %s, and starts no shop', async (approval, stopReason, status) => {
    const limits = approval === 'expired' ? { approvalTtlMs: 200 } : {};
    const { manager, store, shops, waiting, answer } = useManager([planReply()], limits);
    const addEvent = vi.spyOn(store, 'addEvent');
    const id = await manager.start({ duplicateRefund: true }, starter);
    await waiting(id);
    if (approval === 'rejected') await answer(id, 'reject');
    if (approval === 'cancelled') expect(manager.cancel(id)).toBe(true);
    await manager.finished(id);
    expect(await store.getRun(id)).toMatchObject({
      status,
      approval: { status: approval, decidedAt: expect.any(String) },
      report: { outcome: 'inconclusive', stopReason },
    });
    // Not even for a moment does the history say that the run was testing something.
    expect(addEvent.mock.calls.map(([, , changes]) => changes?.status)).not.toContain('running');
    expect(shops.started).toBe(0);
  });

  it('starts no shop when the run is cancelled while the approval is being saved', async () => {
    const { manager, store, shops, answer } = useManager([planReply()]);
    const addEvent = store.addEvent.bind(store);
    vi.spyOn(store, 'addEvent').mockImplementation(async (...args) => {
      if (args[1].event.type === 'approval_decided') {
        setTimeout(() => manager.cancel(id), 20);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return addEvent(...args);
    });
    const id = await manager.start({ duplicateRefund: true }, starter);
    expect(await answer(id, 'approve')).toMatchObject({ ok: true });
    await manager.finished(id);
    expect(shops.started).toBe(0);
    expect(await store.getRun(id)).toMatchObject({
      status: 'cancelled',
      approval: { status: 'approved' },
      report: { outcome: 'inconclusive', stopReason: 'cancelled' },
    });
  });

  it('saves a Gemini failure with its code', async () => {
    const { manager, store } = useManager([400]);
    const id = await manager.start({ duplicateRefund: true }, starter);
    await manager.finished(id);
    expect(await store.getRun(id)).toMatchObject({
      status: 'failed',
      errorCode: expect.stringMatching(/^GEMINI_/),
      approval: null,
      report: { outcome: 'inconclusive', stopReason: 'model_error' },
    });
  });

  it('no longer accepts an answer or a cancellation once the run has ended', async () => {
    const { manager, waiting, answer } = useManager([planReply()]);
    const id = await manager.start({ duplicateRefund: true }, starter);
    const request = await waiting(id);
    await answer(id, 'reject');
    await manager.finished(id);
    expect(manager.decide(id, answerTo(request))).toBeNull();
    expect(manager.cancel(id)).toBe(false);
    expect(manager.decide('nope', {})).toBeNull();
  });
});

describe('when saving fails', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it('does not start a run that cannot be saved', async () => {
    const { manager, store, requests } = useManager([planReply()]);
    store.failCreate = true;
    await expect(manager.start({ duplicateRefund: true }, starter)).rejects.toThrow('no database');
    expect(requests).toHaveLength(0);
  });

  it('starts no shop when the approval cannot be saved', async () => {
    quiet();
    const { manager, store, shops, answer, requests } = useManager([planReply(), refundTwice]);
    store.failEvent = 'approval_decided';
    const id = await manager.start({ duplicateRefund: true }, starter);
    await answer(id, 'approve');
    await manager.finished(id);
    expect(shops.started).toBe(0);
    expect(requests).toHaveLength(1);
    expect(await store.getRun(id)).toMatchObject({ status: 'failed', errorCode: 'STORAGE_FAILED' });
  });

  it('has saved the approval before the first shop starts', async () => {
    const { manager, store, shops, answer } = useManager([planReply(), 'Done.']);
    const addEvent = store.addEvent.bind(store);
    vi.spyOn(store, 'addEvent').mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return addEvent(...args);
    });
    const id = await manager.start({ duplicateRefund: true }, starter);
    await answer(id, 'approve');
    await manager.finished(id);
    expect(shops).toMatchObject({ started: 1, statusAtFirst: 'running' });
  });

  it('stops the run when an event is lost, and never calls it a pass', async () => {
    quiet();
    const { manager, store, answer } = useManager([planReply(), refundTwice, 'Done.']);
    store.failEvent = 'tool';
    const id = await manager.start({ duplicateRefund: false }, starter);
    await answer(id, 'approve');
    await manager.finished(id);
    expect(await store.getRun(id)).toMatchObject({
      status: 'failed',
      errorCode: 'STORAGE_FAILED',
      report: { outcome: 'inconclusive' },
    });
    // Nothing is saved after the gap except the end of the run.
    expect(typesOf(await store.listEvents(id)).slice(-2)).toEqual(['decision', 'run_finished']);
  });

  it('survives a result that cannot be saved', async () => {
    const errors = quiet();
    const { manager, store, answer } = useManager([planReply()]);
    store.failFinish = true;
    const id = await manager.start({ duplicateRefund: true }, starter);
    await answer(id, 'reject');
    await manager.finished(id);
    expect(errors).toHaveBeenCalled();
    expect(manager.cancel(id)).toBe(false);
  });

  it('saves an unexpected error as a failed run without its text', async () => {
    quiet();
    const { store } = useManager([]);
    const manager = new RunManager({
    ledger: new InMemoryUsageLedger(),
      store,
      createModel: () => async () => { throw new Error('secret detail'); },
      startShop: startSandbox,
    });
    const id = await manager.start({ duplicateRefund: true }, starter);
    await manager.finished(id);
    const run = await store.getRun(id);
    expect(run).toMatchObject({ status: 'failed', errorCode: 'INTERNAL_ERROR', report: null });
    expect(JSON.stringify([run, await store.listEvents(id)])).not.toContain('secret detail');
  });
});

it('the agent, tools, policy, engine and report never import the store or the manager', () => {
  for (const folder of ['agent', 'mcp', 'policy', 'engine', 'report', 'llm', 'mock-api']) {
    const path = new URL(`../src/${folder}/`, import.meta.url);
    for (const file of readdirSync(path)) {
      expect(readFileSync(new URL(file, path), 'utf8'), `${folder}/${file}`).not.toMatch(/from '\.\.\/(store|runs)\//);
    }
  }
});
