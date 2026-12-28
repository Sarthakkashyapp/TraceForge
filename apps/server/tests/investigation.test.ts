import type { RequestListener } from 'node:http';
import { describe, expect, it, onTestFinished } from 'vitest';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { Investigation } from '../src/engine/investigation.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { proveFailure } from '../src/engine/proof.js';
import type { ExecutionLimits, WorkflowStepInput } from '../src/engine/workflow.js';
import { openToolSession } from '../src/mcp/client.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import { PolicyGuard } from '../src/policy/policy-guard.js';
import {
  createOrder,
  listProducts,
  payOrder,
  readOrder,
  readPayment,
  refund,
  useFakeApi,
  useSandbox,
} from './helpers.js';

/** Starts one run and drives it only through its MCP client, as the agent will. */
async function useRun(baseUrl: string, limits?: Partial<ExecutionLimits>) {
  const investigation = new Investigation({ baseUrl, rules: [REFUND_WITHIN_PAYMENT], limits });
  const guard = new PolicyGuard(40);
  guard.approve({ operationIds: operationIdSchema.options, actors: ['userA'] });
  const client = await openToolSession({ investigation, guard, startSandbox });
  onTestFinished(() => client.close());

  return {
    client,
    investigation,
    execute: (step: WorkflowStepInput) => client.callTool('execute_request', step),
    readState: async () => {
      const result = await client.callTool('get_workflow_state');
      if (!result.ok) throw new Error(result.error.message);
      return result.output;
    },
  };
}

const order = { id: 'ord_1', productId: 'prod_keyboard', quantity: 1, total: 1000, status: 'created' };
const payment = { id: 'pay_1', orderId: 'ord_1', amount: 1000, status: 'succeeded' };

/** A shop whose refund answers are chosen by the test. */
const useShopWithRefunds = (onRefund: RequestListener) =>
  useFakeApi((req, res) => {
    const send = (body: unknown) => res.writeHead(201).end(JSON.stringify(body));
    if (req.url === '/orders') return send(order);
    if (req.url?.endsWith('/payments')) return send(payment);
    return onRefund(req, res);
  });

describe('step recording', () => {
  it('starts empty, with the rule unknown', async () => {
    const { readState } = await useRun(await useSandbox());
    expect(await readState()).toEqual({
      requests: [],
      orders: [],
      payments: [],
      refunds: [],
      rules: [
        {
          ruleId: 'refund-within-payment',
          status: 'unknown',
          reason: 'No successful payment observed.',
        },
      ],
    });
  });

  it('records each request and response, including rejected ones', async () => {
    const { execute, investigation, readState } = await useRun(await useSandbox());
    for (const step of [createOrder, payOrder, refund(5000)]) await execute(step);

    expect((await readState()).requests).toEqual([
      { step: 1, operationId: 'createOrder', actor: 'userA', status: 201, errorCode: null },
      { step: 2, operationId: 'createPayment', actor: 'userA', status: 201, errorCode: null },
      { step: 3, operationId: 'createRefund', actor: 'userA', status: 409, errorCode: null },
    ]);
    const [, paid, rejected] = investigation.attempts;
    // The step keeps its placeholder; the record keeps what was really sent.
    expect(paid?.step.pathParams).toEqual({ id: '$order.id' });
    expect(paid?.record?.request.path).toMatch(/^\/orders\/ord_.+\/payments$/);
    expect(rejected?.record?.response.body).toMatchObject({
      error: { code: 'REFUND_EXCEEDS_BALANCE' },
    });
    expect((await readState()).refunds).toEqual([]);
  });

  it('records a request that was never sent and continues the run', async () => {
    const { execute, investigation, readState } = await useRun(await useSandbox());
    expect(await execute(payOrder)).toMatchObject({ error: { code: 'UNKNOWN_BINDING' } });
    await execute(createOrder);
    expect(await execute(payOrder)).toMatchObject({ ok: true });
    expect((await readState()).requests[0]).toMatchObject({
      step: 1,
      status: null,
      errorCode: 'UNKNOWN_BINDING',
    });
    // Nothing was sent, so it does not make the rule uncertain.
    expect(investigation.checkRules()).toMatchObject([{ status: 'passed' }]);
  });

  it('does not record requests that the policy guard or input check refused', async () => {
    const { client, investigation } = await useRun(await useSandbox());
    await client.callTool('execute_request', { ...listProducts, actor: 'userB' });
    await client.callTool('execute_request', { ...listProducts, url: 'http://example.com' });
    expect(investigation.attempts).toEqual([]);
  });

  it('runs requests sent together one at a time, in order', async () => {
    let active = 0;
    let mostActive = 0;
    const baseUrl = await useFakeApi((_req, res) => {
      active += 1;
      mostActive = Math.max(mostActive, active);
      setTimeout(() => {
        active -= 1;
        res.end('[]');
      }, 20);
    });
    const { execute, investigation } = await useRun(baseUrl);
    await Promise.all([1, 2, 3, 4].map(() => execute(listProducts)));
    expect(mostActive).toBe(1);
    expect(investigation.attempts.map((attempt) => attempt.number)).toEqual([1, 2, 3, 4]);
  });
});

describe('rule checks after each request', () => {
  it('detects the duplicate refund when the bug is on', async () => {
    const { execute, investigation, readState } = await useRun(await useSandbox(true));
    for (const step of [createOrder, payOrder, refund(1000), refund(1000)]) await execute(step);

    expect(investigation.attempts.map(({ checks }) => checks.map((c) => c.status))).toEqual([
      ['unknown'],
      ['passed'],
      ['passed'],
      ['violated'],
    ]);
    const state = await readState();
    expect(state.rules).toEqual([
      {
        ruleId: 'refund-within-payment',
        status: 'violated',
        violations: [
          {
            paymentId: state.payments[0]?.id,
            limit: 1000,
            actual: 2000,
            refundIds: state.refunds.map((item) => item.id),
            steps: [2, 3, 4],
          },
        ],
      },
    ]);
  });

  it('reports no violation for the same requests when the bug is off', async () => {
    const { execute, readState } = await useRun(await useSandbox(false));
    for (const step of [createOrder, payOrder, refund(1000), refund(1000)]) await execute(step);
    const state = await readState();
    expect(state.requests.at(-1)).toMatchObject({ status: 409 });
    expect(state.rules).toMatchObject([{ status: 'passed' }]);
  });

  it('records steps that the existing proof engine can replay, minimize and verify', async () => {
    const { execute, investigation } = await useRun(await useSandbox(true));
    const chosen = [
      listProducts,
      createOrder,
      payOrder,
      readOrder,
      refund(1000),
      readPayment,
      refund(1000),
    ];
    for (const step of chosen) await execute(step);

    const proof = await proveFailure({
      steps: investigation.attempts.map((attempt) => attempt.step),
      rule: REFUND_WITHIN_PAYMENT,
      startSandbox: () => startSandbox({ duplicateRefund: true }),
    });
    expect(proof.status).toBe('verified');
    expect(proof.minimization).toMatchObject({ keptSteps: [2, 3, 5, 7], status: 'one_minimal' });
  });
});

describe('unknown outcomes', () => {
  it.each<[string, string, RequestListener]>([
    ['times out', 'REQUEST_TIMEOUT', () => {}],
    ['loses its connection', 'REQUEST_FAILED', (req) => void req.socket.destroy()],
    ['gets an unreadable answer', 'INVALID_RESPONSE', (_req, res) => void res.end('<html>')],
  ])('never passes the rule after a refund that %s', async (_name, code, onRefund) => {
    const baseUrl = await useShopWithRefunds(onRefund);
    const { execute, readState } = await useRun(baseUrl, { requestTimeoutMs: 100 });
    await execute(createOrder);
    await execute(payOrder);
    expect((await readState()).rules).toMatchObject([{ status: 'passed' }]);

    expect(await execute(refund(1000))).toMatchObject({ error: { code } });
    const state = await readState();
    expect(state.requests[2]).toMatchObject({ step: 3, status: null, errorCode: code });
    expect(state.rules).toEqual([
      {
        ruleId: 'refund-within-payment',
        status: 'unknown',
        reason: 'Step 3 may have changed data, but its result is unknown.',
      },
    ]);
  });

  it('treats a server error after a refund as unknown', async () => {
    const body = JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Failed.' } });
    const baseUrl = await useShopWithRefunds((_req, res) => res.writeHead(500).end(body));
    const { execute, readState } = await useRun(baseUrl);
    for (const step of [createOrder, payOrder, refund(1000)]) await execute(step);
    expect((await readState()).rules).toMatchObject([{ status: 'unknown' }]);
  });

  it('keeps a violation that was already proved', async () => {
    let refunds = 0;
    const baseUrl = await useShopWithRefunds((_req, res) => {
      refunds += 1;
      if (refunds > 2) return; // the third refund never answers
      const answer = { id: `ref_${refunds}`, paymentId: 'pay_1', amount: 1000, status: 'succeeded' };
      res.writeHead(201).end(JSON.stringify(answer));
    });
    const { execute, readState } = await useRun(baseUrl, { requestTimeoutMs: 100 });
    const steps = [createOrder, payOrder, refund(1000), refund(1000), refund(1000)];
    for (const step of steps) await execute(step);
    expect((await readState()).rules).toMatchObject([
      { status: 'violated', violations: [{ actual: 2000 }] },
    ]);
  });

  it('is not affected by a failed read', async () => {
    const baseUrl = await useShopWithRefunds((_req, res) => void res.end('<html>'));
    const { execute, readState } = await useRun(baseUrl);
    for (const step of [createOrder, payOrder, readPayment]) await execute(step);
    const state = await readState();
    expect(state.requests[2]).toMatchObject({ errorCode: 'INVALID_RESPONSE' });
    expect(state.rules).toMatchObject([{ status: 'passed' }]);
  });

  it('keeps the response when only the capture was wrong', async () => {
    const { execute, readState } = await useRun(await useSandbox(true));
    for (const step of [createOrder, payOrder, refund(1000)]) await execute(step);
    const result = await execute({ ...refund(1000), capture: { '$refund.id': 'response.typo' } });
    expect(result).toMatchObject({ error: { code: 'CAPTURE_FAILED' } });

    const state = await readState();
    expect(state.requests[3]).toMatchObject({ status: 201, errorCode: 'CAPTURE_FAILED' });
    expect(state.refunds).toHaveLength(2);
    expect(state.rules).toMatchObject([{ status: 'violated' }]);
  });
});

describe('isolation between runs', () => {
  it('shares nothing, even when two runs work at the same time', async () => {
    const buggy = await useRun(await useSandbox(true));
    const correct = await useRun(await useSandbox(false));
    for (const step of [createOrder, payOrder, refund(1000), refund(1000)]) {
      await Promise.all([buggy.execute(step), correct.execute(step)]);
    }
    const first = await buggy.readState();
    const second = await correct.readState();
    expect(first.rules).toMatchObject([{ status: 'violated' }]);
    expect(second.rules).toMatchObject([{ status: 'passed' }]);
    expect(first.payments).toHaveLength(1);
    expect(second.payments).toHaveLength(1);
    expect(first.payments[0]?.id).not.toBe(second.payments[0]?.id);

    const third = await useRun(await useSandbox(true));
    expect((await third.readState()).requests).toEqual([]);
  });

  it('gives the agent no way to ask for another run', async () => {
    const { client } = await useRun(await useSandbox());
    expect(await client.callTool('get_workflow_state', { runId: 'other' })).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    });
  });
});

describe('information leakage', () => {
  it('returns only the listed fields, with no settings, owner or address', async () => {
    const { execute, readState } = await useRun(await useSandbox(true));
    for (const step of [createOrder, payOrder, refund(1000), refund(1000)]) await execute(step);
    const state = await readState();
    expect(Object.keys(state)).toEqual(['requests', 'orders', 'payments', 'refunds', 'rules']);
    expect(Object.keys(state.orders[0] ?? {}).sort()).toEqual(
      ['createdBy', 'id', 'productId', 'quantity', 'step', 'total'],
    );
    expect(JSON.stringify(state)).not.toMatch(
      /duplicateRefund|bug|seeded|ownerId|sandbox|sbx_|127\.0\.0\.1|baseUrl/i,
    );
  });
});
