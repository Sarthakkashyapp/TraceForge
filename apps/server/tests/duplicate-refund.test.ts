import { describe, expect, it } from 'vitest';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { findFirstViolation, runWorkflow } from '../src/engine/workflow-runner.js';
import type { WorkflowStepInput } from '../src/engine/workflow.js';
import { createOrder, payOrder, refund, useSandbox } from './helpers.js';

const run = (baseUrl: string, steps: WorkflowStepInput[]) =>
  runWorkflow({ baseUrl, steps, rules: [REFUND_WITHIN_PAYMENT] });

const duplicateRefund = [createOrder, payOrder, refund(1000), refund(1000)];

describe('duplicate refund: create order -> pay -> refund -> refund again', () => {
  it('detects the violation when the bug is on', async () => {
    const result = await run(await useSandbox(true), duplicateRefund);

    expect(result.outcome).toEqual({ status: 'completed' });
    expect(result.history.map((record) => record.response.status)).toEqual([201, 201, 201, 201]);
    expect(result.checks.map((check) => check.result.status)).toEqual([
      'unknown', // no payment yet
      'passed', // paid 1000, refunded 0
      'passed', // refunded 1000 of 1000
      'violated', // refunded 2000 of 1000
    ]);

    const [payment] = result.state.payments.values();
    expect(findFirstViolation(result)).toEqual({
      afterStep: 4,
      result: {
        ruleId: 'refund-within-payment',
        status: 'violated',
        violations: [
          {
            paymentId: payment?.id,
            limit: 1000,
            actual: 2000,
            refundIds: [...result.state.refunds.keys()],
            steps: [2, 3, 4],
          },
        ],
      },
    });
  });

  it('reports no violation for the same workflow when the bug is off', async () => {
    const result = await run(await useSandbox(false), duplicateRefund);

    expect(result.outcome).toEqual({ status: 'completed' });
    expect(result.history.map((record) => record.response.status)).toEqual([201, 201, 201, 409]);
    expect(result.history[3]?.response.body).toMatchObject({
      error: { code: 'REFUND_EXCEEDS_BALANCE' },
    });
    expect(findFirstViolation(result)).toBeUndefined();
    expect(result.checks.at(-1)?.result.status).toBe('passed');
  });

  it('detects partial refunds that together exceed the payment', async () => {
    const steps = [createOrder, payOrder, refund(600), refund(600)];

    const buggy = await run(await useSandbox(true), steps);
    expect(findFirstViolation(buggy)?.result).toMatchObject({
      violations: [{ limit: 1000, actual: 1200 }],
    });

    const correct = await run(await useSandbox(false), steps);
    expect(findFirstViolation(correct)).toBeUndefined();
  });

  it('allows valid partial refunds, even when the bug is on', async () => {
    const steps = [createOrder, payOrder, refund(400), refund(600)];
    for (const bugOn of [true, false]) {
      const result = await run(await useSandbox(bugOn), steps);
      expect(result.history.every((record) => record.response.ok)).toBe(true);
      expect(findFirstViolation(result)).toBeUndefined();
    }
  });

  it('hides the bug from a single-request test', async () => {
    const result = await run(await useSandbox(true), [createOrder, payOrder, refund(1500)]);
    expect(result.history[2]?.response.status).toBe(409);
    expect(findFirstViolation(result)).toBeUndefined();
  });
});
