import { describe, expect, it, onTestFinished } from 'vitest';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { Investigation, type Attempt } from '../src/engine/investigation.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { prepareReplay } from '../src/engine/replay-steps.js';
import type { ReplaySandbox, StartReplaySandbox } from '../src/engine/replay.js';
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

const ruleId = REFUND_WITHIN_PAYMENT.id;
const startBuggy: StartReplaySandbox = () => startSandbox({ duplicateRefund: true });

/** A step, or a function that writes one after seeing the run, as an agent does. */
type AgentStep = WorkflowStepInput | ((run: Investigation) => WorkflowStepInput);

async function useRun(
  options: {
    baseUrl?: string;
    replaySandbox?: StartReplaySandbox;
    maxReplays?: number;
    limits?: Partial<ExecutionLimits>;
  } = {},
) {
  const investigation = new Investigation({
    baseUrl: options.baseUrl ?? (await useSandbox(true)),
    rules: [REFUND_WITHIN_PAYMENT],
    limits: options.limits,
  });
  const guard = new PolicyGuard(40, options.maxReplays);
  guard.approve({ operationIds: operationIdSchema.options, actors: ['userA'] });
  const client = await openToolSession({
    investigation,
    guard,
    startSandbox: options.replaySandbox ?? startBuggy,
  });
  onTestFinished(() => client.close());
  return {
    client,
    guard,
    investigation,
    execute: async (steps: AgentStep[]) => {
      for (const step of steps) {
        const args = typeof step === 'function' ? step(investigation) : step;
        await client.callTool('execute_request', args);
      }
    },
    replay: () => client.callTool('replay_workflow', { ruleId }),
    minimize: () => client.callTool('minimize_failure', { ruleId }),
  };
}

const lastId = (items: ReadonlyMap<string, unknown>) => [...items.keys()].at(-1)!;
const withId = (step: WorkflowStepInput, id: string) => ({ ...step, pathParams: { id } });
const refundRealId: AgentStep = (run) => withId(refund(1000), lastId(run.state.payments));
const payRealId: AgentStep = (run) => withId(payOrder, lastId(run.state.orders));

const duplicateRefund = [createOrder, payOrder, refund(1000), refund(1000)];

describe('a real failure stays provable however the agent wrote its steps', () => {
  it.each<[string, AgentStep[], number[]]>([
    ['placeholders throughout', duplicateRefund, [1, 2, 3, 4]],
    ['real IDs throughout', [createOrder, payRealId, refundRealId, refundRealId], [1, 2, 3, 4]],
    ['one real ID', [createOrder, payOrder, refund(1000), refundRealId], [1, 2, 3, 4]],
    ['a request that was never sent', [refund(1000), ...duplicateRefund], [2, 3, 4, 5]],
    [
      'a mistyped capture on the last refund',
      [
        createOrder,
        payOrder,
        refund(1000),
        { ...refund(1000), capture: { '$refund.id': 'response.typo' } },
      ],
      [1, 2, 3, 4],
    ],
    [
      'a mistyped capture on the payment',
      [
        createOrder,
        { ...payOrder, capture: { '$payment.id': 'response.typo' } },
        refundRealId,
        refundRealId,
      ],
      [1, 2, 3, 4],
    ],
    [
      'placeholder names reused for a second order',
      [createOrder, payOrder, createOrder, payOrder, refund(1000), refund(1000)],
      // Both refunds stay with the second order, as in the run.
      [3, 4, 5, 6],
    ],
    [
      'a made-up ID that returned 404',
      [createOrder, payOrder, withId(readOrder, 'ord_madeup'), refund(1000), refund(1000)],
      [1, 2, 4, 5],
    ],
    [
      'its own placeholders named like ours, but shifted',
      [
        listProducts,
        { ...createOrder, capture: { '$step3.id': 'response.id' } },
        { ...withId(payOrder, '$step3.id'), capture: { '$step2.id': 'response.id' } },
        withId(refund(1000), '$step2.id'),
        withId(refund(1000), '$step2.id'),
      ],
      [2, 3, 4, 5],
    ],
  ])('%s', async (_name, steps, expectedSteps) => {
    const { execute, minimize, replay } = await useRun();
    await execute(steps);

    expect(await replay()).toMatchObject({
      output: { outcome: 'reproduced', violations: [{ limit: 1000, actual: 2000 }] },
    });
    const result = await minimize();
    if (!result.ok) throw new Error(result.error.message);
    expect(result.output).toMatchObject({
      status: 'verified',
      minimization: 'one_minimal',
      incompleteReason: null,
      verification: { reproduced: 3, conclusive: 3, required: 3 },
    });
    // Original numbers, so the result can be matched with the run's own history.
    expect(result.output.steps.map((step) => step.step)).toEqual(expectedSteps);
    expect(result.output.steps.map((step) => step.operationId)).toEqual([
      'createOrder',
      'createPayment',
      'createRefund',
      'createRefund',
    ]);
  });
});

describe('replay preparation', () => {
  async function prepared(steps: AgentStep[]) {
    const run = await useRun();
    await run.execute(steps);
    return { ...run, plan: prepareReplay(run.investigation.attempts) };
  }

  it('names each created ID after its step and keeps fixed IDs', async () => {
    const { plan } = await prepared([listProducts, createOrder, payRealId, refund(1000)]);
    expect(plan.stepNumbers).toEqual([1, 2, 3, 4]);
    // The payment was made with a real ID, but its own capture still worked.
    expect(plan.steps).toEqual([
      { operationId: 'listProducts', actor: 'userA', pathParams: {}, capture: {} },
      {
        operationId: 'createOrder',
        actor: 'userA',
        pathParams: {},
        body: { productId: 'prod_keyboard', quantity: 1 },
        capture: { '$step2.id': 'response.id' },
      },
      {
        operationId: 'createPayment',
        actor: 'userA',
        pathParams: { id: '$step2.id' },
        body: { amount: 1000 },
        capture: { '$step3.id': 'response.id' },
      },
      {
        operationId: 'createRefund',
        actor: 'userA',
        pathParams: { id: '$step3.id' },
        body: { amount: 1000 },
        capture: {},
      },
    ]);
  });

  it('replaces other captured values with what was really sent', async () => {
    const { plan } = await prepared([
      { ...createOrder, capture: { '$order.id': 'response.id', '$total': 'response.total' } },
      { ...payOrder, body: { amount: '$total' } },
    ]);
    expect(plan.steps[1]?.body).toEqual({ amount: 1000 });
  });

  it('converts created IDs inside a request body', () => {
    const attempt = (number: number, body: Record<string, unknown>, id: string) =>
      ({
        number,
        step: { operationId: 'createOrder', actor: 'userA', pathParams: {}, body, capture: {} },
        record: { response: { status: 201, ok: true, body: { id } } },
        error: null,
        checks: [],
      }) as unknown as Attempt;
    const plan = prepareReplay([
      attempt(1, { productId: 'prod_keyboard' }, 'ord_1'),
      attempt(2, { nested: [{ related: 'ord_1' }], note: 'about ord_1' }, 'ord_2'),
    ]);
    // Only an exact ID is replaced, never part of a longer text.
    expect(plan.steps[1]?.body).toEqual({
      nested: [{ related: '$step1.id' }],
      note: 'about ord_1',
    });
  });

  it('never changes the recorded history', async () => {
    const { client, investigation, execute, minimize, replay } = await useRun();
    await execute([refund(1), createOrder, payRealId, refundRealId, refundRealId]);
    const before = structuredClone(investigation.attempts);
    const stateBefore = await client.callTool('get_workflow_state');
    await replay();
    await minimize();
    prepareReplay(investigation.attempts).steps[0]!.capture['$changed'] = 'response.id';
    expect(investigation.attempts).toEqual(before);
    expect(await client.callTool('get_workflow_state')).toEqual(stateBefore);
  });

  it('keeps the full proof in the backend, linked to the original steps', async () => {
    const { investigation, execute, minimize, replay } = await useRun();
    await execute([refund(1), ...duplicateRefund]);
    await replay();
    await minimize();
    expect(investigation.replays[0]?.replay.history).toHaveLength(4);
    expect(investigation.proofs[0]?.plan.stepNumbers).toEqual([2, 3, 4, 5]);
    expect(investigation.proofs[0]?.proof.status).toBe('verified');
  });
});

/** Counts sandboxes and remembers their IDs. */
function countSandboxes(start: StartReplaySandbox = startBuggy) {
  const ids: string[] = [];
  let open = 0;
  return {
    ids,
    openCount: () => open,
    start: async (): Promise<ReplaySandbox> => {
      const sandbox = await start();
      ids.push(sandbox.id);
      open += 1;
      return {
        ...sandbox,
        close: async () => {
          await sandbox.close();
          open -= 1;
        },
      };
    },
  };
}

describe('independent sandboxes', () => {
  it('uses a new sandbox for every replay and closes them all', async () => {
    const sandboxes = countSandboxes();
    const { investigation, execute, minimize } = await useRun({ replaySandbox: sandboxes.start });
    await execute(duplicateRefund);
    const result = await minimize();
    expect(result).toMatchObject({ output: { status: 'verified' } });
    if (result.ok) expect(sandboxes.ids).toHaveLength(result.output.replaysUsed);
    expect(new Set(sandboxes.ids).size).toBe(sandboxes.ids.length);
    expect(sandboxes.openCount()).toBe(0);

    // The three final replays share no sandbox and no payment.
    const final = investigation.proofs[0]!.proof.replays.filter((r) => r.purpose === 'verify');
    expect(final).toHaveLength(3);
    expect(new Set(final.map((replay) => replay.sandboxId)).size).toBe(3);
    expect(new Set(final.map((replay) => replay.history[1]?.request.path)).size).toBe(3);
  });

  it('does not verify when the backend keeps returning the same sandbox', async () => {
    const shared = await startSandbox({ duplicateRefund: true });
    onTestFinished(() => shared.close());
    const { execute, minimize } = await useRun({
      replaySandbox: async () => ({ ...shared, close: async () => {} }),
    });
    await execute(duplicateRefund);
    const result = await minimize();
    expect(result).toMatchObject({
      output: { status: 'inconclusive', verification: { reproduced: 0, conclusive: 0 } },
    });
  });
});

describe('evidence that is not good enough', () => {
  it('does not verify when only two of three final replays reproduce', async () => {
    const steps = 4;
    // 1 reproduction and one attempt to remove each step come before the final three.
    const firstFinal = 1 + steps + 1;
    let started = 0;
    const { execute, minimize } = await useRun({
      replaySandbox: () => {
        started += 1;
        return startSandbox({ duplicateRefund: started !== firstFinal });
      },
    });
    await execute(duplicateRefund);
    expect(await minimize()).toMatchObject({
      output: { status: 'unstable', verification: { reproduced: 2, conclusive: 3, required: 3 } },
    });
  });

  it('is inconclusive when sandboxes cannot start, and hides why', async () => {
    const { execute, minimize, replay } = await useRun({
      replaySandbox: () => Promise.reject(new Error('MARKER 127.0.0.1:5000')),
    });
    await execute(duplicateRefund);
    const results = [await replay(), await minimize()];
    expect(results).toMatchObject([
      { output: { outcome: 'inconclusive', violations: [] } },
      { output: { status: 'inconclusive', minimization: null, steps: [] } },
    ]);
    expect(JSON.stringify(results)).not.toMatch(/MARKER|127\.0\.0\.1/);
  });

  it('refuses to minimize when a lost response leaves the rule unknown', async () => {
    let refunds = 0;
    const baseUrl = await useFakeApi((req, res) => {
      const send = (body: object) => res.writeHead(201).end(JSON.stringify(body));
      if (req.url === '/orders') {
        const order = { id: 'ord_1', productId: 'prod_keyboard', quantity: 1, total: 1000 };
        return send({ ...order, status: 'created' });
      }
      if (req.url?.endsWith('/payments')) {
        return send({ id: 'pay_1', orderId: 'ord_1', amount: 1000, status: 'succeeded' });
      }
      refunds += 1;
      if (refunds === 1) return; // the first refund never answers
      send({ id: `ref_${refunds}`, paymentId: 'pay_1', amount: 1000, status: 'succeeded' });
    });
    const sandboxes = countSandboxes();
    const run = await useRun({
      baseUrl,
      replaySandbox: sandboxes.start,
      limits: { requestTimeoutMs: 200 },
    });
    await run.execute([createOrder, payOrder, refund(1000), refund(1000)]);
    expect(run.investigation.checkRules()).toMatchObject([{ status: 'unknown' }]);
    expect(await run.minimize()).toMatchObject({
      error: { code: 'EVIDENCE_INCOMPLETE', message: expect.stringContaining('Step 3') },
    });
    expect(sandboxes.ids).toEqual([]);

    // One more observed refund proves the violation without the lost one.
    await run.execute([refund(1000)]);
    expect(await run.minimize()).toMatchObject({
      output: {
        status: 'verified',
        excludedSteps: [{ step: 3, reason: 'no_usable_response' }],
        steps: [{ step: 1 }, { step: 2 }, { step: 4 }, { step: 5 }],
      },
    });
  });

  it('refuses to minimize a correct run', async () => {
    const run = await useRun({ baseUrl: await useSandbox(false), replaySandbox: startSandbox });
    await run.execute([...duplicateRefund, readPayment]);
    expect(await run.replay()).toMatchObject({ output: { outcome: 'not_reproduced' } });
    expect(await run.minimize()).toMatchObject({ error: { code: 'NO_VIOLATION' } });
  });

  it('refuses an unknown rule and an empty run', async () => {
    const run = await useRun();
    expect(await run.replay()).toMatchObject({ error: { code: 'NOTHING_TO_REPLAY' } });
    expect(await run.client.callTool('minimize_failure', { ruleId: 'other' })).toMatchObject({
      error: { code: 'UNKNOWN_RULE' },
    });
    expect(run.guard.remainingReplays).toBe(30);
  });
});

describe('replay budget', () => {
  it('counts every replay across both tools', async () => {
    const { execute, guard, minimize, replay } = await useRun();
    await execute(duplicateRefund);
    expect(await replay()).toMatchObject({ output: { remainingReplays: 29 } });
    // 1 reproduction + 4 minimization attempts + 3 verifications
    expect(await minimize()).toMatchObject({ output: { replaysUsed: 8, remainingReplays: 21 } });
    expect(guard.remainingReplays).toBe(21);
  });

  it('keeps enough exploratory replays back for one proof', async () => {
    const sandboxes = countSandboxes();
    const run = await useRun({ maxReplays: 5, replaySandbox: sandboxes.start });
    await run.execute(duplicateRefund);
    expect(await run.replay()).toMatchObject({ output: { remainingReplays: 4 } });
    expect(await run.replay()).toMatchObject({ error: { code: 'LIMIT_REACHED' } });
    expect(sandboxes.ids).toHaveLength(1);

    // No replays are left to minimize with, but the final three were protected.
    expect(await run.minimize()).toMatchObject({
      output: {
        status: 'verified',
        minimization: 'incomplete',
        incompleteReason: 'replay_limit',
        verification: { reproduced: 3 },
        replaysUsed: 4,
        remainingReplays: 0,
      },
    });
    expect(await run.minimize()).toMatchObject({ error: { code: 'LIMIT_REACHED' } });
    expect(sandboxes.ids).toHaveLength(5);
  });

  it('refuses a proof that could not finish', async () => {
    const sandboxes = countSandboxes();
    const run = await useRun({ maxReplays: 3, replaySandbox: sandboxes.start });
    await run.execute(duplicateRefund);
    expect(await run.minimize()).toMatchObject({ error: { code: 'LIMIT_REACHED' } });
    expect(sandboxes.ids).toEqual([]);
  });

  it('does not let two proofs share one budget', async () => {
    const run = await useRun();
    await run.execute(duplicateRefund);
    const results = await Promise.all([run.minimize(), run.minimize()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({
      error: { code: 'LIMIT_REACHED' },
    });
  });

  it('replays only operations that are still approved', async () => {
    const run = await useRun();
    await run.execute(duplicateRefund);
    run.guard.approve({ operationIds: ['listProducts'], actors: ['userA'] });
    expect(await run.replay()).toMatchObject({ error: { code: 'APPROVAL_REQUIRED' } });
    expect(await run.minimize()).toMatchObject({ error: { code: 'APPROVAL_REQUIRED' } });
    expect(run.guard.remainingReplays).toBe(30);
  });
});

it('proof results reveal no settings, addresses or sandbox IDs', async () => {
  const { execute, minimize, replay } = await useRun();
  await execute(duplicateRefund);
  const text = JSON.stringify([await replay(), await minimize()]);
  expect(text).toContain('verified');
  expect(text).not.toMatch(/duplicateRefund|bug|seeded|ownerId|sandbox|sbx_|127\.0\.0\.1|baseUrl/i);
});
