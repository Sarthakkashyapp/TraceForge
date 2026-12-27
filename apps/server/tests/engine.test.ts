import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkInvariant,
  invariantRuleSchema,
  REFUND_WITHIN_PAYMENT,
} from '../src/engine/invariants.js';
import { createTrackedState } from '../src/engine/state-tracker.js';
import { runWorkflow } from '../src/engine/workflow-runner.js';
import type { WorkflowStepInput } from '../src/engine/workflow.js';
import { createOrder, payOrder, refund, useFakeApi, useSandbox } from './helpers.js';

const listProducts: WorkflowStepInput = { operationId: 'listProducts', actor: 'userA' };
const rules = [REFUND_WITHIN_PAYMENT];

describe('invariant checker', () => {
  const payment = (id: string, step: number) =>
    ({ id, orderId: 'o', amount: 1000, status: 'succeeded', step }) as const;
  const refundOf = (id: string, paymentId: string, amount: number, step: number) =>
    ({ id, paymentId, amount, status: 'succeeded', step }) as const;

  it('allows refunds exactly equal to the payment', () => {
    const state = createTrackedState();
    state.payments.set('p1', payment('p1', 1));
    state.refunds.set('r1', refundOf('r1', 'p1', 1000, 2));
    expect(checkInvariant(REFUND_WITHIN_PAYMENT, state).status).toBe('passed');
  });

  it('checks each payment separately', () => {
    const state = createTrackedState();
    state.payments.set('p1', payment('p1', 1)).set('p2', payment('p2', 2));
    state.refunds
      .set('r1', refundOf('r1', 'p1', 700, 3))
      .set('r2', refundOf('r2', 'p1', 700, 4));
    // Total refunds (1400) are below total payments (2000), but p1 is still wrong.
    expect(checkInvariant(REFUND_WITHIN_PAYMENT, state)).toMatchObject({
      status: 'violated',
      violations: [{ paymentId: 'p1', actual: 1400, steps: [1, 3, 4] }],
    });
  });

  it('returns unknown when the related payment was not observed', () => {
    const state = createTrackedState();
    state.payments.set('p1', payment('p1', 1));
    state.refunds.set('r1', refundOf('r1', 'other', 5000, 2));
    expect(checkInvariant(REFUND_WITHIN_PAYMENT, state).status).toBe('unknown');
  });

  it('rejects rules outside the supported template', () => {
    expect(
      invariantRuleSchema.safeParse({ ...REFUND_WITHIN_PAYMENT, type: 'javascript' }).success,
    ).toBe(false);
  });
});

describe('workflow runner safety', () => {
  it('uses new IDs in each sandbox for the same steps', async () => {
    const steps = [createOrder, payOrder];
    const first = await runWorkflow({ baseUrl: await useSandbox(), steps, rules });
    const second = await runWorkflow({ baseUrl: await useSandbox(), steps, rules });
    expect(second.outcome).toEqual({ status: 'completed' });
    expect([...second.state.payments.keys()]).not.toEqual([...first.state.payments.keys()]);
  });

  it('fails clearly when a needed earlier step is missing', async () => {
    const result = await runWorkflow({
      baseUrl: await useSandbox(true),
      steps: [createOrder, refund(1000)],
      rules,
    });
    expect(result.outcome).toMatchObject({ status: 'failed', step: 2, code: 'UNKNOWN_BINDING' });
    expect(result.history).toHaveLength(1);
  });

  it('sends nothing when any step is invalid', async () => {
    const result = await runWorkflow({
      baseUrl: await useSandbox(),
      steps: [createOrder, { operationId: 'deleteEverything', actor: 'userA' } as never],
      rules,
    });
    expect(result.outcome).toMatchObject({ status: 'failed', step: 2, code: 'INVALID_STEP' });
    expect(result.history).toHaveLength(0);
  });

  it.each(['../payments', '..', 'a/b', 'a?x=1', ''])('refuses the path value %j', async (id) => {
    const result = await runWorkflow({
      baseUrl: await useSandbox(),
      steps: [{ operationId: 'getOrder', actor: 'userA', pathParams: { id } }],
      rules,
    });
    expect(result.outcome).toMatchObject({ code: 'INVALID_PATH_PARAMETER' });
  });

  it('stops at the request limit', async () => {
    const result = await runWorkflow({
      baseUrl: await useSandbox(),
      steps: [listProducts, listProducts, listProducts],
      rules,
      limits: { maxRequests: 2 },
    });
    expect(result.outcome).toEqual({ status: 'limit_reached', nextStep: 3 });
    expect(result.history).toHaveLength(2);
  });
});

describe('untrusted API responses', () => {
  it('stops waiting for a slow API', async () => {
    const baseUrl = await useFakeApi(() => {});
    const result = await runWorkflow({
      baseUrl,
      steps: [listProducts],
      rules,
      limits: { requestTimeoutMs: 100 },
    });
    expect(result.outcome).toMatchObject({ code: 'REQUEST_TIMEOUT' });
  });

  it.each([
    ['an oversized body', 200, JSON.stringify('x'.repeat(5000)), 'RESPONSE_TOO_LARGE'],
    ['invalid JSON', 200, '<html>', 'INVALID_RESPONSE'],
    ['the wrong shape', 200, '{"unexpected":true}', 'INVALID_RESPONSE'],
    ['an unknown error shape', 500, '{}', 'INVALID_RESPONSE'],
  ])('rejects %s', async (_name, status, body, code) => {
    const baseUrl = await useFakeApi((_req, res) => res.writeHead(status).end(body));
    const result = await runWorkflow({
      baseUrl,
      steps: [listProducts],
      rules,
      limits: { maxResponseBytes: 1000 },
    });
    expect(result.outcome).toMatchObject({ status: 'failed', code });
  });

  it('does not follow redirects', async () => {
    let requests = 0;
    const baseUrl = await useFakeApi((_req, res) => {
      requests += 1;
      res.writeHead(302, { Location: '/elsewhere' }).end();
    });
    const result = await runWorkflow({ baseUrl, steps: [listProducts], rules });
    expect(result.outcome).toMatchObject({ code: 'REQUEST_FAILED' });
    expect(requests).toBe(1);
  });
});

describe('architecture boundary', () => {
  it.each(['engine', 'contracts'])('%s never refers to the mock shop or its bugs', (folder) => {
    const directory = new URL(`../src/${folder}/`, import.meta.url);
    for (const file of readdirSync(directory)) {
      const source = readFileSync(new URL(file, directory), 'utf8');
      expect(source, file).not.toMatch(/mock-api\/|SeededBugs|duplicateRefund/);
    }
  });
});
