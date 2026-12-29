import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/agent.js';
import { investigateSandbox } from '../src/agent/investigate-sandbox.js';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { proveFailure } from '../src/engine/proof.js';
import { createGeminiModel } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import { PolicyGuard } from '../src/policy/policy-guard.js';
import { FAKE_KEY, useFakeGemini, type FakeReply } from './fake-gemini.js';
import { createOrder, listProducts, payOrder, refund } from './helpers.js';

const ruleId = REFUND_WITHIN_PAYMENT.id;
const execute = (...steps: object[]): FakeReply => ({
  calls: steps.map((step) => ['execute_request', step]),
});
const minimize: FakeReply = { calls: [['minimize_failure', { ruleId }]] };
/** In a correct shop, the rule is then tested and "passed", so a careless verdict would be a pass. */
const tested = [execute(createOrder), execute(payOrder, refund(1000), refund(1000))];
const correct = { bug: false };
const broken = execute(createOrder, payOrder, refund(1000), refund(1000));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Runs the agent and cancels it when an event, or the start of a numbered sandbox, says so. */
async function runAndCancel(
  replies: FakeReply[],
  when: { event?: (event: AgentEvent) => boolean; sandbox?: number; afterMs?: number },
  options: { bug?: boolean; pacer?: RequestPacer; rateLimitDelayMs?: number } = {},
) {
  const controller = new AbortController();
  const gemini = useFakeGemini(replies);
  const events: AgentEvent[] = [];
  const sandboxes = { started: 0, closed: 0 };
  let cancelledAt = 0;
  let requestsAtCancel = 0;
  const cancel = () => {
    if (controller.signal.aborted) return;
    cancelledAt = performance.now();
    requestsAtCancel = gemini.requests.length;
    controller.abort();
  };

  const running = investigateSandbox({
    signal: controller.signal,
    approval: { operationIds: operationIdSchema.options, actors: ['userA'] },
    rules: [REFUND_WITHIN_PAYMENT],
    askModel: createGeminiModel({
      apiKey: FAKE_KEY,
      model: 'gemini-test',
      pacer: options.pacer ?? new RequestPacer(0),
      rateLimitDelayMs: options.rateLimitDelayMs,
    }),
    onEvent: (event) => {
      events.push(event);
      if (!when.event?.(event)) return;
      if (when.afterMs === undefined) cancel();
      else setTimeout(cancel, when.afterMs);
    },
    startSandbox: async () => {
      sandboxes.started += 1;
      if (sandboxes.started === when.sandbox) cancel();
      const sandbox = await startSandbox({ duplicateRefund: options.bug ?? true });
      return {
        ...sandbox,
        close: async () => {
          sandboxes.closed += 1;
          await sandbox.close();
        },
      };
    },
  });
  const result = await running;
  expect(controller.signal.aborted).toBe(true);
  // No Gemini request starts after the cancellation, and every shop is deleted.
  expect(gemini.requests).toHaveLength(requestsAtCancel);
  expect(sandboxes.closed).toBe(sandboxes.started);
  expect(performance.now() - cancelledAt).toBeLessThan(2_000);
  // A cancellation is never described as another reason, such as a time limit.
  const reasons = events.flatMap((event) => (event.type === 'stopped' ? [event.reason] : []));
  expect(reasons).not.toContain('time_limit');
  expect(reasons.at(-1)).toBe(result.stopReason);
  return { result, events, sandboxes };
}

const isDecision = (number: number) => (event: AgentEvent) =>
  event.type === 'decision' && event.number === number;
const isTool = (count: number) => {
  let seen = 0;
  return (event: AgentEvent) => event.type === 'tool' && ++seen === count;
};

describe('cancelling a run', () => {
  it('before it starts: nothing is asked or sent', async () => {
    const { result } = await runAndCancel(tested, { sandbox: 1 });
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      stopReason: 'cancelled',
      usage: { decisions: 0, toolCalls: 0 },
      report: { outcome: 'inconclusive', complete: false, operations: [] },
    });
  });

  it('during a Gemini request: the request is aborted and the evidence kept', async () => {
    const { result } = await runAndCancel(
      [...tested, 'HANG'],
      { event: isTool(4), afterMs: 100 },
      correct,
    );
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      stopReason: 'cancelled',
      errorCode: null,
      rules: [{ status: 'passed' }],
      report: { outcome: 'inconclusive', stopReason: 'cancelled' },
    });
    expect(result.report.operations.map(({ response }) => response?.status)).toEqual([
      201, 201, 201, 409,
    ]);
    expect(result.report.limitations.join()).toContain('cancelled');
  });

  it('while waiting for a turn', async () => {
    // Long enough for the test to fail if the wait ignores the cancellation.
    const { result } = await runAndCancel(
      tested,
      { event: isTool(1), afterMs: 50 },
      { pacer: new RequestPacer(30_000) },
    );
    expect(result).toMatchObject({ stopReason: 'cancelled', usage: { toolCalls: 1 } });
    expect(result.report.operations).toHaveLength(1);
  });

  it('while waiting to retry after a rate limit', async () => {
    const limited: FakeReply = { status: 429, error: { code: 'rate_limit_exceeded', message: '' } };
    const { result } = await runAndCancel(
      [...tested, limited, 'Done.'],
      { event: (event) => event.type === 'retry', afterMs: 50 },
      { ...correct, rateLimitDelayMs: 30_000 },
    );
    expect(result).toMatchObject({ verdict: 'inconclusive', stopReason: 'cancelled' });
  });

  it('between tool calls: the rest of the reply is not run', async () => {
    const { result, events } = await runAndCancel(
      [execute(createOrder, payOrder, refund(1000), refund(1000))],
      { event: isTool(2) },
    );
    expect(events.filter(({ type }) => type === 'tool')).toHaveLength(2);
    expect(result).toMatchObject({ verdict: 'inconclusive', usage: { toolCalls: 2 } });
    expect(result.report.operations.map(({ operationId }) => operationId)).toEqual([
      'createOrder',
      'createPayment',
    ]);
  });

  it('just as Gemini finishes: it is still not a pass', async () => {
    const { result, events } = await runAndCancel(
      [...tested, 'Done.'],
      { event: (event) => event.type === 'stopped' && event.reason === 'model_finished' },
      correct,
    );
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      stopReason: 'cancelled',
      rules: [{ status: 'passed' }],
      report: { outcome: 'inconclusive', complete: false },
    });
    expect(events.at(-1)).toMatchObject({ type: 'stopped', reason: 'cancelled' });
  });

  it('after a violation: it is kept, and no proof starts', async () => {
    const { result, events, sandboxes } = await runAndCancel([broken], { event: isTool(4) });
    expect(events.some(({ type }) => type === 'fallback_proof')).toBe(false);
    expect(result).toMatchObject({
      verdict: 'violation_not_verified',
      stopReason: 'cancelled',
      errorCode: null,
      proofs: [],
      report: { outcome: 'violation_not_verified', findings: [{ level: 'observed', proof: null }] },
    });
    expect(sandboxes.started).toBe(1);
  });

  // Sandbox 1 is the run, 2 the reproduction, 3 to 6 the four removals, 7 to 9 the final replays.
  it.each([
    ['the reproduction', 2, null, 0],
    ['the minimization', 4, 'cancelled', 0],
    ['the first final replay', 7, null, 0],
    ['the last final replay', 9, null, 2],
  ])('during %s of a proof that Gemini asked for: not verified', async (_name, sandbox, reason, conclusive) => {
    const { result, sandboxes } = await runAndCancel([broken, minimize], { sandbox });
    expect(sandboxes.started).toBe(sandbox);
    expect(result).toMatchObject({
      verdict: 'violation_not_verified',
      stopReason: 'cancelled',
      proofs: [{ status: 'inconclusive', incompleteReason: reason, verification: { conclusive, required: 3 } }],
      report: { findings: [{ level: 'observed', proof: { status: 'inconclusive' } }] },
    });
  });

  it('during the proof that code started by itself', async () => {
    const { result, events, sandboxes } = await runAndCancel([broken, 'Done.'], { sandbox: 8 });
    expect(sandboxes.started).toBe(8);
    expect(result).toMatchObject({
      verdict: 'violation_not_verified',
      stopReason: 'cancelled',
      proofs: [{ status: 'inconclusive', verification: { reproduced: 1, conclusive: 1 } }],
    });
    expect(events.at(-1)).toMatchObject({ type: 'stopped', reason: 'cancelled' });
  });

  it('after a proof is complete: the proof stays valid', async () => {
    const { result } = await runAndCancel([broken, minimize], {
      event: (event) => event.type === 'stopped',
    });
    expect(result).toMatchObject({
      verdict: 'bug_verified',
      stopReason: 'proof_verified',
      report: { findings: [{ level: 'verified', proof: { verification: { reproduced: 3 } } }] },
    });
  });
});

describe('the backend', () => {
  it('refuses requests and replays after a cancellation, whoever asks', () => {
    const controller = new AbortController();
    const guard = new PolicyGuard(5, 30, controller.signal);
    guard.approve({ operationIds: ['listProducts'], actors: ['userA'] });
    expect(guard.reserve('listProducts', 'userA')).toBe(1);
    controller.abort();
    expect(() => guard.reserve('listProducts', 'userA')).toThrow('cancelled');
    expect(() => guard.checkApproval('listProducts', 'userA')).toThrow('cancelled');
    expect(guard.remainingRequests).toBe(4);
  });

  it('still needs three final replays when the signal is never used', async () => {
    const proof = await proveFailure({
      steps: [listProducts, createOrder, payOrder, refund(1000), refund(1000)],
      rule: REFUND_WITHIN_PAYMENT,
      startSandbox: () => startSandbox({ duplicateRefund: true }),
      signal: new AbortController().signal,
    });
    expect(proof).toMatchObject({
      status: 'verified',
      verification: { reproduced: 3, conclusive: 3, required: 3 },
    });
    expect(proof.replays.filter(({ purpose }) => purpose === 'verify')).toHaveLength(3);
  });
});
