import { describe, expect, it } from 'vitest';
import type { AgentResult } from '../src/agent/agent.js';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { Investigation } from '../src/engine/investigation.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { explainUntestedLimit, listRefundAttempts } from '../src/engine/refund-evidence.js';
import type { WorkflowStepInput } from '../src/engine/workflow.js';
import { openToolSession } from '../src/mcp/client.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import { PolicyGuard } from '../src/policy/policy-guard.js';
import { buildRunReport } from '../src/report/run-report.js';
import { createOrder, listProducts, payOrder, refund, useFakeApi, useSandbox } from './helpers.js';

const ruleId = REFUND_WITHIN_PAYMENT.id;

/** Sends steps through the real tools and returns the evidence they leave behind. */
async function record(
  steps: WorkflowStepInput[],
  options: { bug?: boolean; baseUrl?: string; replayBug?: boolean } = {},
) {
  const investigation = new Investigation({
    baseUrl: options.baseUrl ?? (await useSandbox(options.bug ?? true)),
    rules: [REFUND_WITHIN_PAYMENT],
    // Short only for shops that never answer: a healthy one can be slow on a busy computer.
    limits: options.baseUrl ? { requestTimeoutMs: 1_000 } : undefined,
  });
  const guard = new PolicyGuard(40);
  guard.approve({ operationIds: operationIdSchema.options, actors: ['userA'] });
  const startReplay = () => startSandbox({ duplicateRefund: options.replayBug ?? true });
  const client = await openToolSession({ investigation, guard, startSandbox: startReplay });
  for (const step of steps) await client.callTool('execute_request', step);
  const prove = async () => {
    const proof = await client.callTool('minimize_failure', { ruleId });
    if (!proof.ok) throw new Error(proof.error.code);
    return proof.output;
  };
  return { investigation, prove };
}

const resultWith = (changes: Partial<AgentResult> = {}): AgentResult => ({
  verdict: 'inconclusive',
  stopReason: 'model_finished',
  errorCode: null,
  rateLimit: null,
  rules: [],
  proofs: [],
  closingText: null,
  usage: { decisions: 1, totalTokens: 1, toolCalls: 1, durationMs: 1 },
  ...changes,
});

/** A shop that answers normally, except for chosen refunds, counted from 1. */
async function useShopWithBadRefunds(bad: Record<number, 'hang' | 'drop' | 403 | 500 | 'nonsense'>) {
  let refunds = 0;
  let ids = 0;
  return useFakeApi((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      const { amount } = JSON.parse(text || '{}') as { amount?: number };
      const id = `id_${++ids}`;
      const send = (status: number, body: object) => {
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      };
      const owner = req.url!.split('/')[2]!;
      if (req.url === '/orders') {
        return send(201, { id, productId: 'p', quantity: 1, total: 1000, status: 'created' });
      }
      if (req.url!.endsWith('/payments')) {
        return send(201, { id, orderId: owner, amount, status: 'succeeded' });
      }
      const problem = bad[++refunds];
      if (problem === 'hang') return;
      if (problem === 'drop') return req.socket.destroy();
      if (typeof problem === 'number') return send(problem, { error: { code: 'BROKEN', message: 'x' } });
      if (problem === 'nonsense') return send(201, { hello: 'world' });
      return send(201, { id, paymentId: owner, amount, status: 'succeeded' });
    });
  });
}

describe('refund evidence', () => {
  it('shows amounts, balances and answers in a correct shop', async () => {
    const { investigation } = await record(
      [createOrder, payOrder, refund(1500), refund(600), refund(500), refund(400), refund(1)],
      { bug: false },
    );
    const refunds = listRefundAttempts(investigation.attempts);
    const paymentId = [...investigation.state.payments.keys()][0];
    const refused = { outcome: 'refused', acceptedAmount: null, errorCode: null };
    const conflict = { response: { status: 409, errorCode: 'REFUND_EXCEEDS_BALANCE' } };
    expect(refunds).toMatchObject([
      { step: 3, requestedAmount: 1500, remainingBefore: 1000, remainingAfter: 1000, excess: 'single', ...refused, ...conflict },
      { step: 4, requestedAmount: 600, remainingBefore: 1000, remainingAfter: 400, excess: 'none', outcome: 'accepted', acceptedAmount: 600, response: { status: 201, errorCode: null } },
      { step: 5, requestedAmount: 500, remainingBefore: 400, remainingAfter: 400, excess: 'combined', ...refused, ...conflict },
      { step: 6, requestedAmount: 400, remainingBefore: 400, remainingAfter: 0, excess: 'none', outcome: 'accepted' },
      { step: 7, requestedAmount: 1, remainingBefore: 0, remainingAfter: 0, excess: 'combined', ...refused, ...conflict },
    ]);
    for (const item of refunds) {
      expect(item).toMatchObject({ actor: 'userA', paymentId, paymentStep: 2, paymentAmount: 1000 });
    }
  });

  it('shows a balance below zero when the shop refunds too much', async () => {
    const { investigation } = await record([createOrder, payOrder, refund(1000), refund(1000)]);
    expect(listRefundAttempts(investigation.attempts)[1]).toMatchObject({
      outcome: 'accepted',
      excess: 'combined',
      remainingBefore: 0,
      remainingAfter: -1000,
      response: { status: 201 },
    });
  });

  it('keeps the balances of two payments apart', async () => {
    const steps = [createOrder, payOrder, refund(1000), createOrder, payOrder, refund(300)];
    const { investigation } = await record(steps, { bug: false });
    expect(listRefundAttempts(investigation.attempts)).toMatchObject([
      { paymentStep: 2, remainingAfter: 0 },
      { paymentStep: 5, remainingBefore: 1000, remainingAfter: 700, excess: 'none' },
    ]);
  });

  it.each([
    ['a timeout', 'hang', 'REQUEST_TIMEOUT', null],
    ['a lost connection', 'drop', 'REQUEST_FAILED', null],
    ['an unreadable answer', 'nonsense', 'INVALID_RESPONSE', null],
    ['a 500', 500, null, { status: 500, errorCode: 'BROKEN' }],
  ] as const)('does not guess the balance after %s', async (_name, problem, errorCode, response) => {
    const baseUrl = await useShopWithBadRefunds({ 2: problem });
    const steps = [createOrder, payOrder, refund(400), refund(500), refund(1500), refund(100)];
    const { investigation } = await record(steps, { baseUrl });
    expect(listRefundAttempts(investigation.attempts)).toMatchObject([
      { outcome: 'accepted', remainingAfter: 600 },
      // What we sent is known. What happened is not.
      { outcome: 'unknown', paymentId: 'id_2', requestedAmount: 500, acceptedAmount: null, remainingBefore: 600, remainingAfter: null, errorCode, response },
      // More than the whole payment is excessive whatever the balance is.
      { outcome: 'accepted', remainingBefore: null, remainingAfter: null, excess: 'single' },
      { outcome: 'accepted', remainingBefore: null, remainingAfter: null, excess: null },
    ]);
  });

  it('invents nothing for unsent requests, unknown payments and missing amounts', async () => {
    const { investigation } = await record([
      refund(1000),
      { ...refund(1000), pathParams: { id: 'pay_madeup' } },
      createOrder,
      payOrder,
      { ...refund(1), body: { amount: 'all' } },
      { ...refund(1), body: undefined },
    ]);
    const unknown = { remainingBefore: null, remainingAfter: null, excess: null, paymentAmount: null };
    expect(listRefundAttempts(investigation.attempts)).toMatchObject([
      { outcome: 'not_sent', paymentId: null, requestedAmount: null, response: null, errorCode: 'UNKNOWN_BINDING', ...unknown },
      { outcome: 'refused', paymentId: 'pay_madeup', paymentStep: null, requestedAmount: 1000, response: { status: 404 }, ...unknown },
      { outcome: 'refused', requestedAmount: null, remainingBefore: 1000, excess: null, response: { status: 400 } },
      { outcome: 'refused', requestedAmount: null, remainingBefore: 1000, excess: null, response: { status: 400 } },
    ]);
  });
});

describe('the report', () => {
  it('reports a verified bug with its evidence, without changing the history', async () => {
    const run = await record([listProducts, createOrder, payOrder, refund(1000), refund(1000)]);
    const proof = await run.prove();
    const before = structuredClone(run.investigation.attempts);
    const result = resultWith({ verdict: 'bug_verified', stopReason: 'proof_verified', proofs: [proof] });
    const report = buildRunReport(run.investigation, result);

    expect(report).toMatchObject({
      outcome: 'bug_verified',
      complete: true,
      rules: [{ ruleId, status: 'violated', description: expect.stringContaining('must never exceed') }],
      limitations: [],
    });
    expect(report.findings).toHaveLength(1);
    const [finding] = report.findings;
    if (finding?.level !== 'verified') throw new Error('Expected a verified finding.');
    expect(finding.text).toBe('Refunds of 2000 were accepted for a payment of 1000.');
    expect(finding.violations).toMatchObject([{ limit: 1000, actual: 2000, steps: [3, 4, 5] }]);
    // Original step numbers: the product list was not needed.
    expect(finding.proof?.steps).toMatchObject([
      { step: 2, method: 'POST', path: '/orders', capture: { '$step2.id': 'response.id' } },
      { step: 3, path: '/orders/$step2.id/payments', body: { amount: 1000 } },
      { step: 4, path: '/payments/$step3.id/refunds', body: { amount: 1000 } },
      { step: 5, path: '/payments/$step3.id/refunds', body: { amount: 1000 } },
    ]);
    const { verification } = finding.proof!;
    expect(verification).toMatchObject({ reproduced: 3, conclusive: 3, required: 3, separateCopies: 3 });
    expect(verification.replays.map(({ number }) => number)).toEqual([1, 2, 3]);
    for (const replay of verification.replays) {
      expect(replay).toMatchObject({ outcome: 'reproduced', violations: [{ limit: 1000, actual: 2000 }] });
      expect(replay.responses.map(({ status }) => status)).toEqual([201, 201, 201, 201]);
    }
    const payments = verification.replays.map(({ violations }) => violations[0]?.paymentId);
    expect(new Set(payments).size).toBe(3);

    expect(report.operations.map(({ step, operationId, response }) => [step, operationId, response?.status])).toEqual([
      [1, 'listProducts', 200],
      [2, 'createOrder', 201],
      [3, 'createPayment', 201],
      [4, 'createRefund', 201],
      [5, 'createRefund', 201],
    ]);
    // Changing the report must not change the evidence.
    report.operations[1]!.request!.body = 'changed';
    finding.violations[0]!.actual = 0;
    expect(run.investigation.attempts).toEqual(before);
  });

  it('says "observed", not "verified", when there is no successful proof', async () => {
    const steps = [createOrder, payOrder, refund(1000), refund(1000)];
    const unproved = await record(steps);
    expect(buildRunReport(unproved.investigation, resultWith())).toMatchObject({
      outcome: 'violation_not_verified',
      findings: [{ level: 'observed', proof: null }],
    });

    const failed = await record(steps, { replayBug: false });
    const proof = await failed.prove();
    expect(buildRunReport(failed.investigation, resultWith({ proofs: [proof] }))).toMatchObject({
      outcome: 'violation_not_verified',
      findings: [{ level: 'observed', proof: { status: 'not_reproduced', steps: [], minimization: null } }],
    });
  });

  it('does not count a proof that the run never received', async () => {
    const run = await record([createOrder, payOrder, refund(1000), refund(1000)]);
    await run.prove();
    const report = buildRunReport(run.investigation, resultWith({ stopReason: 'tool_error' }));
    expect(report).toMatchObject({ outcome: 'violation_not_verified', findings: [{ level: 'observed' }] });
  });

  it('keeps a violation even if the agent lost sight of it', async () => {
    const run = await record([createOrder, payOrder, refund(1000), refund(1000)]);
    const result = resultWith({ verdict: 'no_violation_found' });
    expect(buildRunReport(run.investigation, result).outcome).toBe('violation_not_verified');
  });

  it('lists server errors and lost answers as suspected, never as broken rules', async () => {
    const baseUrl = await useShopWithBadRefunds({ 1: 500, 2: 'hang' });
    const run = await record([createOrder, payOrder, refund(100), refund(100)], { baseUrl });
    const report = buildRunReport(run.investigation, resultWith());
    expect(report).toMatchObject({
      outcome: 'inconclusive',
      rules: [{ status: 'unknown', reason: expect.stringContaining('Step 3') }],
      findings: [
        { level: 'suspected', kind: 'server_error', step: 3 },
        { level: 'suspected', kind: 'unknown_outcome', step: 4 },
      ],
      operations: [{}, {}, { response: { status: 500 } }, { request: null, response: null, errorCode: 'REQUEST_TIMEOUT' }],
    });
    expect(report.limitations.join()).toContain('unknown outcome');
  });

  it('never uses what Gemini says', async () => {
    const run = await record([createOrder, payOrder, refund(1000), refund(1000)], { bug: false });
    const claims = 'VERIFIED: I found a serious bug <script>alert(1)</script>';
    const passed = resultWith({ verdict: 'no_violation_found', closingText: claims });
    const report = buildRunReport(run.investigation, passed);
    expect(report).toEqual(buildRunReport(run.investigation, { ...passed, closingText: null }));
    expect(report).toMatchObject({ outcome: 'no_violation_found', findings: [] });
    expect(JSON.stringify(report)).not.toContain('serious bug');
  });

  describe('the refund limit counts as tested', () => {
    const passed = resultWith({
      verdict: 'no_violation_found',
      closingText: 'I tried to refund more than was left, and the shop refused it.',
    });
    const neverSent = 'No refund request was sent';
    const neverChallenged = 'No refund request was shown to ask for more';
    const unclear = 'no answer shows whether the shop checks that balance';

    it.each([
      ['the balance was already used up', [refund(1000), refund(1000)]],
      ['a refund is one more than what is left', [refund(400), refund(601)]],
    ])('when the shop refuses it: %s', async (_name, refunds) => {
      const run = await record([createOrder, payOrder, ...refunds], { bug: false });
      expect(buildRunReport(run.investigation, passed)).toMatchObject({
        outcome: 'no_violation_found',
        rules: [{ status: 'passed', reason: null }],
        limitations: [],
      });
    });

    it.each<[string, boolean, WorkflowStepInput[], string]>([
      ['no refund', false, [], neverSent],
      ['one partial refund', false, [refund(400)], neverChallenged],
      ['refunds of exactly the balance', false, [refund(400), refund(600)], neverChallenged],
      ['one refund above the payment, which even a buggy shop refuses', true, [refund(1500), refund(1000)], neverChallenged],
      ['no excess refund in a buggy shop', true, [refund(400), refund(600)], neverChallenged],
      ['a refund of an unknown payment', false, [{ ...refund(5000), pathParams: { id: 'pay_madeup' } }], neverChallenged],
    ])('not with %s', async (_name, bug, refunds, reason) => {
      const run = await record([createOrder, payOrder, ...refunds], { bug });
      expect(buildRunReport(run.investigation, passed)).toMatchObject({
        outcome: 'inconclusive',
        complete: true,
        rules: [{ status: 'not_tested', reason: expect.stringContaining(reason) }],
        findings: [],
      });
    });

    it('not when another payment, not this one, had an earlier refund', async () => {
      const steps = [createOrder, payOrder, refund(1000), createOrder, payOrder, refund(1000)];
      const run = await record(steps, { bug: true });
      expect(buildRunReport(run.investigation, passed)).toMatchObject({
        outcome: 'inconclusive',
        rules: [{ status: 'not_tested' }],
      });
    });

    it('not when the shop refuses it for another reason', async () => {
      const baseUrl = await useShopWithBadRefunds({ 2: 403 });
      const run = await record([createOrder, payOrder, refund(1000), refund(1000)], { baseUrl });
      const report = buildRunReport(run.investigation, passed);
      expect(report).toMatchObject({
        outcome: 'inconclusive',
        rules: [{ status: 'not_tested', reason: expect.stringContaining(unclear) }],
      });
      expect(report.rules[0]?.reason).toContain('step 4');
    });

    it('not when the answer is lost: the rule is then unknown', async () => {
      const baseUrl = await useShopWithBadRefunds({ 2: 500 });
      const run = await record([createOrder, payOrder, refund(1000), refund(1000)], { baseUrl });
      expect(buildRunReport(run.investigation, passed)).toMatchObject({
        outcome: 'inconclusive',
        rules: [{ status: 'unknown', reason: expect.stringContaining('Step 4') }],
      });
      expect(explainUntestedLimit(listRefundAttempts(run.investigation.attempts))).toContain(unclear);
    });

    it('not without a payment', async () => {
      const none = await record([createOrder], { bug: false });
      expect(buildRunReport(none.investigation, passed)).toMatchObject({
        outcome: 'inconclusive',
        rules: [{ status: 'not_tested', reason: expect.stringContaining('No successful payment') }],
      });
      // If a request was lost, a payment may exist that we never saw.
      const baseUrl = await useFakeApi((_req, res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":{"code":"X","message":"x"}}');
      });
      const lost = await record([createOrder], { baseUrl });
      expect(buildRunReport(lost.investigation, passed)).toMatchObject({
        outcome: 'inconclusive',
        rules: [{ status: 'unknown' }],
      });
    });
  });

  it.each([
    'cancelled',
    'decision_limit',
    'token_limit',
    'tool_call_limit',
    'time_limit',
    'model_error',
    'tool_error',
  ] as const)('never calls a run that ended with %s a pass', async (stopReason) => {
    const run = await record([createOrder, payOrder, refund(1000), refund(1000)], { bug: false });
    // Even if the verdict were wrong.
    const report = buildRunReport(run.investigation, resultWith({ stopReason, verdict: 'no_violation_found' }));
    expect(report).toMatchObject({ outcome: 'inconclusive', complete: false });
    expect(report.limitations).toHaveLength(1);
  });

  it('holds no address, sandbox ID or bug setting', async () => {
    const run = await record([createOrder, payOrder, refund(1000), refund(1000)]);
    const proof = await run.prove();
    const text = JSON.stringify(buildRunReport(run.investigation, resultWith({ proofs: [proof] })));
    for (const secret of ['127.0.0.1', 'localhost', 'http:', 'sbx_', 'sandbox', 'duplicateRefund']) {
      expect(text).not.toContain(secret);
    }
  });
});
