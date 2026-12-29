import { describe, expect, it } from 'vitest';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { countRequests, proveFailure } from '../src/engine/proof.js';
import type { StartReplaySandbox } from '../src/engine/replay.js';
import { findFirstViolation, runWorkflow } from '../src/engine/workflow-runner.js';
import type { WorkflowStepInput } from '../src/engine/workflow.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import {
  createOrder,
  listProducts,
  payOrder,
  readOrder,
  readPayment,
  refund,
  useSandbox,
} from './helpers.js';

const rule = REFUND_WITHIN_PAYMENT;
const sevenSteps = [
  listProducts,
  createOrder,
  payOrder,
  readOrder,
  refund(1000),
  readPayment,
  refund(1000),
];
const fourSteps = [createOrder, payOrder, refund(1000), refund(1000)];

/** Counts sandboxes and lets a test change what a particular one does. */
function trackedSandboxes(bugOn: (call: number) => boolean) {
  const stats = { started: 0, closed: 0 };
  const start: StartReplaySandbox = async () => {
    stats.started += 1;
    const sandbox = await startSandbox({ duplicateRefund: bugOn(stats.started) });
    return {
      ...sandbox,
      close: async () => {
        await sandbox.close();
        stats.closed += 1;
      },
    };
  };
  return { stats, start };
}

describe('duplicate refund proof', () => {
  it('shrinks seven steps to four and verifies them in 3/3 new sandboxes', async () => {
    const { stats, start } = trackedSandboxes(() => true);
    const proof = await proveFailure({ steps: sevenSteps, rule, startSandbox: start });

    expect(proof.status).toBe('verified');
    expect(proof.verification).toEqual({ reproduced: 3, conclusive: 3, required: 3 });
    expect(proof.minimization).toMatchObject({
      steps: fourSteps,
      keptSteps: [2, 3, 5, 7],
      status: 'one_minimal',
    });

    // 1 reproduction + 10 minimization attempts + 3 verifications
    expect(proof.replays.map((replay) => replay.purpose)).toEqual([
      'reproduce',
      ...Array(10).fill('minimize'),
      ...Array(3).fill('verify'),
    ]);
    expect(new Set(proof.replays.map((replay) => replay.sandboxId)).size).toBe(14);
    expect(stats).toEqual({ started: 14, closed: 14 });
  });

  it('keeps complete evidence for each final replay', async () => {
    const { start } = trackedSandboxes(() => true);
    const proof = await proveFailure({ steps: sevenSteps, rule, startSandbox: start });
    const final = proof.replays.filter((replay) => replay.purpose === 'verify');

    expect(new Set(final.map((replay) => replay.bindings['$payment.id'])).size).toBe(3);
    for (const replay of final) {
      const paymentId = replay.bindings['$payment.id'];
      expect(replay.steps).toEqual(fourSteps);
      expect(replay.history.map((record) => record.response.status)).toEqual([201, 201, 201, 201]);
      // The requests used this replay's own payment, not one from an earlier run.
      expect(replay.history[3]?.request.path).toBe(`/payments/${paymentId}/refunds`);
      expect(replay.violation).toMatchObject({
        afterStep: 4,
        result: { violations: [{ paymentId, limit: 1000, actual: 2000 }] },
      });
      expect(Date.parse(replay.finishedAt)).toBeGreaterThanOrEqual(Date.parse(replay.startedAt));
    }
    // The evidence can be stored later without losing anything.
    expect(JSON.parse(JSON.stringify(proof))).toEqual(proof);
    expect(JSON.stringify(proof)).not.toMatch(/duplicateRefund|seeded/i);
  });

  it('really needs each of the four remaining steps', async () => {
    for (let removed = 0; removed < fourSteps.length; removed += 1) {
      const steps = fourSteps.filter((_step, index) => index !== removed);
      const result = await runWorkflow({ baseUrl: await useSandbox(true), steps, rules: [rule] });
      expect(findFirstViolation(result), `without step ${removed + 1}`).toBeUndefined();
    }
  });

  it('does not report a bug when the shop is correct', async () => {
    const { stats, start } = trackedSandboxes(() => false);
    const proof = await proveFailure({ steps: sevenSteps, rule, startSandbox: start });
    expect(proof).toMatchObject({ status: 'not_reproduced', minimization: null });
    expect(stats).toEqual({ started: 1, closed: 1 });
  });
});

describe('uncertain results', () => {
  // Four steps need 1 reproduction + 4 minimization attempts, so replays 6 to 8 are final.
  it('reports unstable when only 2/3 final replays fail', async () => {
    const { start } = trackedSandboxes((call) => call !== 7);
    const proof = await proveFailure({ steps: fourSteps, rule, startSandbox: start });
    expect(proof.status).toBe('unstable');
    expect(proof.verification).toEqual({ reproduced: 2, conclusive: 3, required: 3 });
  });

  it('repeats a final replay after a technical failure and keeps its record', async () => {
    let call = 0;
    const proof = await proveFailure({
      steps: fourSteps,
      rule,
      startSandbox: async () => {
        call += 1;
        if (call === 6) throw new Error('no free port');
        return startSandbox({ duplicateRefund: true });
      },
    });
    expect(proof.status).toBe('verified');
    expect(proof.replays).toHaveLength(9);
    expect(proof.replays[5]).toMatchObject({
      purpose: 'verify',
      outcome: 'inconclusive',
      sandboxId: null,
      reason: 'The sandbox could not start: no free port',
    });
  });

  it('is inconclusive, not bug-free, when the API cannot be reached', async () => {
    const proof = await proveFailure({
      steps: fourSteps,
      rule,
      startSandbox: async () => {
        const sandbox = await startSandbox();
        await sandbox.close();
        return { ...sandbox, close: async () => {} };
      },
    });
    expect(proof.status).toBe('inconclusive');
    expect(proof.replays[0]?.reason).toContain('The API request failed');
  });

  it('reserves three replays for verification when the limit is low', async () => {
    const { start } = trackedSandboxes(() => true);
    const proof = await proveFailure({
      steps: sevenSteps,
      rule,
      startSandbox: start,
      maxReplays: 6,
    });
    expect(proof.replays).toHaveLength(6);
    expect(proof.minimization).toMatchObject({
      status: 'incomplete',
      incompleteReason: 'replay_limit',
    });
    expect(proof.verification.reproduced).toBe(3);
  });

  it.each([
    // 7 to reproduce and 3 x 7 to verify. Nothing is left to minimize with.
    { steps: sevenSteps, maxRequests: 28, sent: 28 },
    { steps: sevenSteps, maxRequests: 33, sent: 28 },
    // One removal fits and succeeds, so only 6 steps are verified: 7 + 6 + 3 x 6.
    { steps: sevenSteps, maxRequests: 34, sent: 31 },
    // A removal of 3 steps would fit, but if it fails, 3 x 4 for the verification would not.
    { steps: fourSteps, maxRequests: 18, sent: 16 },
    { steps: fourSteps, maxRequests: 19, sent: 19 },
  ])('always verifies 3/3 within $maxRequests requests', async ({ steps, maxRequests, sent }) => {
    const { start } = trackedSandboxes(() => true);
    const proof = await proveFailure({ steps, rule, startSandbox: start, maxRequests });
    expect(proof).toMatchObject({
      status: 'verified',
      minimization: { status: 'incomplete', incompleteReason: 'request_limit' },
      verification: { reproduced: 3, conclusive: 3 },
    });
    expect(countRequests(proof.replays)).toBe(sent);
  });

  it('does not go over the request limit to repeat a failed final replay', async () => {
    let started = 0;
    const proof = await proveFailure({
      steps: fourSteps,
      rule,
      maxRequests: 16,
      startSandbox: async () => {
        started += 1;
        if (started === 2) throw new Error('no free port');
        return startSandbox({ duplicateRefund: true });
      },
    });
    // Two of three is not a proof.
    expect(proof).toMatchObject({ status: 'inconclusive', verification: { reproduced: 2, conclusive: 2 } });
    expect(proof.replays).toHaveLength(4);
  });

  it.each([Number.NaN, 27])('refuses %s requests as too few for a proof', async (maxRequests) => {
    const { start } = trackedSandboxes(() => true);
    await expect(
      proveFailure({ steps: sevenSteps, rule, startSandbox: start, maxRequests }),
    ).rejects.toThrow(RangeError);
  });

  it('rejects a limit too small to prove anything', async () => {
    const { start } = trackedSandboxes(() => true);
    await expect(
      proveFailure({ steps: fourSteps, rule, startSandbox: start, maxReplays: 3 }),
    ).rejects.toThrow(RangeError);
  });

  it('keeps evidence unchanged if the caller edits the steps later', async () => {
    const steps: WorkflowStepInput[] = structuredClone(fourSteps);
    const { start } = trackedSandboxes(() => true);
    const proof = await proveFailure({ steps, rule, startSandbox: start });
    steps[0]!.body = { productId: 'changed' };
    expect(proof.originalSteps).toEqual(fourSteps);
    expect(proof.replays[0]?.steps).toEqual(fourSteps);
  });
});
