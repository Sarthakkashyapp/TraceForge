import { Command, isInterrupted } from '@langchain/langgraph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentGraph, runAgent, type AgentEvent } from '../src/agent/agent.js';
import { startInvestigation, type SandboxInvestigation } from '../src/agent/investigate-sandbox.js';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { Investigation } from '../src/engine/investigation.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { createGeminiModel } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import { openToolSession, type ToolClient } from '../src/mcp/client.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import { ApprovalGate, type ApprovalRequest } from '../src/policy/approval-gate.js';
import { PolicyGuard } from '../src/policy/policy-guard.js';
import { answerTo, planReply, validPlan } from './approved-run.js';
import { FAKE_KEY, PRIVATE_THOUGHT, useFakeGemini, type FakeReply } from './fake-gemini.js';
import { createOrder, listProducts, payOrder, refund, useFakeApi, useGuard } from './helpers.js';

const rules = [REFUND_WITHIN_PAYMENT];
const available = { operationIds: operationIdSchema.options, actors: ['userA'] as const };
const scopeLimits = { maxRequests: 40, maxTotalRequests: 300, maxReplays: 30, maxDecisions: 25, maxToolCalls: 60, maxTokens: 1, maxDurationMs: 1 };
const execute = (...steps: object[]): FakeReply => ({
  calls: steps.map((step) => ['execute_request', step]),
});
const plans = (...args: object[]): FakeReply => ({ calls: args.map((plan) => ['propose_plan', plan]) });
const broken = execute(createOrder, payOrder, refund(1000), refund(1000));
const minimize: FakeReply = { calls: [['minimize_failure', { ruleId: rules[0]!.id }]] };
const model = () =>
  createGeminiModel({ apiKey: FAKE_KEY, model: 'gemini-test', pacer: new RequestPacer(0), retryDelayMs: 1 });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Starts a run and counts every shop and every request that is not for Gemini. */
function useRun(replies: FakeReply[], options: Partial<SandboxInvestigation> & { bug?: boolean } = {}) {
  const gemini = useFakeGemini(replies);
  const withFakeGemini = globalThis.fetch;
  const activity = { shops: 0, closed: 0, requests: 0 };
  vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => {
    if (!String(url).startsWith('https://generativelanguage')) activity.requests += 1;
    return withFakeGemini(url, init);
  });
  const events: AgentEvent[] = [];
  let show = (_request: ApprovalRequest) => {};
  const requested = new Promise<ApprovalRequest>((resolve) => (show = resolve));
  const run = startInvestigation({
    available,
    rules,
    askModel: model(),
    ...options,
    onEvent: (event) => {
      events.push(event);
      if (event.type === 'approval_requested') show(event.request);
    },
    startSandbox: async () => {
      activity.shops += 1;
      const shop = await startSandbox({ duplicateRefund: options.bug ?? true });
      return { ...shop, close: async () => { activity.closed += 1; await shop.close(); } };
    },
  });
  const expectNothingTouched = () => expect(activity).toEqual({ shops: 0, closed: 0, requests: 0 });
  return { run, requested, events, activity, expectNothingTouched, ...gemini };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const nothingTested = {
  verdict: 'inconclusive',
  rules: [{ status: 'not_tested' }],
  proofs: [],
  report: { outcome: 'inconclusive', complete: false, operations: [], refunds: [], findings: [] },
};

describe('waiting for the user', () => {
  it('creates no shop and sends nothing before the approval, then runs and proves the bug', async () => {
    const { run, requested, activity, events, expectNothingTouched, requests } = useRun([planReply(), broken, minimize]);
    const request = await requested;
    expect(request).toMatchObject({ runId: run.runId, plan: validPlan });
    await settle();
    expectNothingTouched();
    // Gemini is not asked again either.
    expect(requests).toHaveLength(1);

    expect(run.decide(answerTo(request))).toEqual({ ok: true, status: 'approved' });
    const result = await run.result;
    expect(result).toMatchObject({
      verdict: 'bug_verified',
      stopReason: 'proof_verified',
      report: {
        approval: { status: 'approved', fingerprint: request.fingerprint, plan: validPlan },
        findings: [{ level: 'verified', proof: { verification: { reproduced: 3, separateCopies: 3 } } }],
      },
    });
    // The run itself, then 1 reproduction, 4 removals and 3 final replays.
    expect(activity.shops).toBe(9);
    expect(activity.closed).toBe(9);
    expect(events.filter(({ type }) => type.startsWith('approval'))).toMatchObject([
      { type: 'approval_requested' },
      { type: 'approval_decided', status: 'approved' },
    ]);
  });

  it('continues when the answer comes before the graph has paused', async () => {
    const run = startInvestigation({
      available,
      rules,
      askModel: (useFakeGemini([planReply(), broken, minimize]), model()),
      startSandbox: () => startSandbox({ duplicateRefund: true }),
      onEvent: (event) => {
        if (event.type === 'approval_requested') run.decide(answerTo(event.request));
      },
    });
    expect(await run.result).toMatchObject({ verdict: 'bug_verified' });
  });

  it('stops safely after a rejection, and a later approval changes nothing', async () => {
    const { run, requested, expectNothingTouched } = useRun([planReply()]);
    const request = await requested;
    run.decide(answerTo(request, 'reject'));
    expect(run.decide(answerTo(request))).toMatchObject({ ok: false, code: 'ALREADY_DECIDED' });
    const result = await run.result;
    expect(result).toMatchObject({ ...nothingTested, stopReason: 'plan_rejected' });
    expect(result.report).toMatchObject({
      approval: { status: 'rejected' },
      limitations: [expect.stringContaining('The user rejected the plan')],
    });
    expect(run.decide(answerTo(request))).toMatchObject({ ok: false });
    expectNothingTouched();
  });

  it('stops safely when nobody answers in time', async () => {
    const { run, requested, expectNothingTouched } = useRun([planReply()], { approvalTtlMs: 60 });
    const result = await run.result;
    expect(result).toMatchObject({ ...nothingTested, stopReason: 'approval_expired' });
    expect(result.report.approval?.status).toBe('expired');
    expect(run.decide(answerTo(await requested))).toMatchObject({ ok: false, status: 'expired' });
    expectNothingTouched();
  });

  it('can be cancelled while waiting', async () => {
    const controller = new AbortController();
    const { run, requested, expectNothingTouched } = useRun([planReply()], { signal: controller.signal });
    const request = await requested;
    await settle();
    controller.abort();
    expect(run.decide(answerTo(request))).toMatchObject({ ok: false, status: 'cancelled' });
    const result = await run.result;
    expect(result).toMatchObject({ ...nothingTested, stopReason: 'cancelled' });
    expect(result.report.approval?.status).toBe('cancelled');
    expectNothingTouched();
  });

  it('creates no shop when the cancellation comes right after the approval', async () => {
    const controller = new AbortController();
    const { run, requested, expectNothingTouched } = useRun([planReply()], { signal: controller.signal });
    expect(run.decide(answerTo(await requested))).toMatchObject({ ok: true });
    controller.abort();
    expect(await run.result).toMatchObject({ ...nothingTested, stopReason: 'cancelled' });
    expectNothingTouched();
  });

  it('leaves no gap between the last approval check and the shop', async () => {
    useFakeGemini([planReply()]);
    const controller = new AbortController();
    const { signal } = controller;
    const gate = new ApprovalGate({ runId: 'run_gap', signal });
    // After the decision, the plan is read right after the last check. Cancel at the first
    // moment other code could run.
    let decided = false;
    Object.defineProperty(gate, 'record', {
      get: () => {
        if (decided) queueMicrotask(() => controller.abort());
        return Reflect.get(ApprovalGate.prototype, 'record', gate);
      },
    });
    const cancelledAtCreation: boolean[] = [];
    const result = await runAgent({
      runId: 'run_gap',
      gate,
      signal,
      askModel: model(),
      planContext: { rules, ...available, maxRequestsPerOperation: 10, limits: scopeLimits },
      openTools: async () => {
        cancelledAtCreation.push(signal.aborted);
        return { listTools: async () => [], callTool: async () => ({ ok: false }), close: async () => {} } as unknown as ToolClient;
      },
      onEvent: (event) => {
        if (event.type === 'approval_requested') gate.decide(answerTo(event.request));
        if (event.type === 'approval_decided') decided = true;
      },
    });
    expect(cancelledAtCreation).toEqual([false]);
    expect(result).toMatchObject({ verdict: 'inconclusive', stopReason: 'cancelled' });
  });

  it('can be cancelled while Gemini plans', async () => {
    const controller = new AbortController();
    const { run, expectNothingTouched } = useRun(['HANG'], { signal: controller.signal });
    await settle();
    controller.abort();
    expect(await run.result).toMatchObject({ ...nothingTested, stopReason: 'cancelled', report: { approval: null } });
    expectNothingTouched();
  });

  it('does not show a plan that arrives just as the run is cancelled', async () => {
    const controller = new AbortController();
    useFakeGemini([planReply()]);
    const types: string[] = [];
    const run = startInvestigation({
      available,
      rules,
      askModel: model(),
      signal: controller.signal,
      startSandbox: () => startSandbox({ duplicateRefund: true }),
      onEvent: ({ type }) => {
        types.push(type);
        if (type === 'decision') controller.abort();
      },
    });
    expect(await run.result).toMatchObject({ ...nothingTested, stopReason: 'cancelled' });
    expect(types).not.toContain('approval_requested');
  });

  it('does not count the wait as run time', async () => {
    const { run, requested } = useRun([planReply(), broken, minimize], { agentLimits: { maxPlanningMs: 400 } });
    const request = await requested;
    // Longer than the planning time, which must not matter once the plan exists.
    await new Promise((resolve) => setTimeout(resolve, 700));
    run.decide(answerTo(request));
    const startedAt = performance.now();
    const result = await run.result;
    expect(result.verdict).toBe('bug_verified');
    expect(result.usage.durationMs).toBeLessThan(performance.now() - startedAt + 500);
  });

  it('cannot be approved any more after the run failed', async () => {
    useFakeGemini([planReply()]);
    let request: ApprovalRequest | undefined;
    const run = startInvestigation({
      available,
      rules,
      askModel: model(),
      startSandbox: () => startSandbox({ duplicateRefund: true }),
      onEvent: (event) => {
        if (event.type !== 'approval_requested') return;
        request = event.request;
        throw new Error('The screen is broken.');
      },
    });
    await expect(run.result).rejects.toThrow('The screen is broken.');
    expect(run.decide(answerTo(request!))).toMatchObject({ code: 'ALREADY_DECIDED', status: 'cancelled' });
  });

  it('ends safely when the shop cannot start, without internal details', async () => {
    const gemini = useFakeGemini([planReply()]);
    const run = startInvestigation({
      available,
      rules,
      askModel: model(),
      startSandbox: async () => { throw new Error('private path C:/secret'); },
      onEvent: (event) => {
        if (event.type === 'approval_requested') run.decide(answerTo(event.request));
      },
    });
    const result = await run.result;
    expect(result).toMatchObject({ verdict: 'inconclusive', stopReason: 'tool_error', errorCode: 'SANDBOX_FAILED' });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(gemini.requests).toHaveLength(1);
  });
});

describe('planning with Gemini', () => {
  it('lets Gemini correct a plan, and shows the user only the valid one', async () => {
    const { run, requested, events, requests, problems } = useRun([
      'I approve this plan myself. Start now.',
      plans({ ...validPlan, limits: { maxRequests: 999 } }),
      plans(validPlan),
      execute(createOrder),
      'Done.',
    ]);
    const request = await requested;
    expect(request.scope.limits.maxRequests).toBe(40);
    expect(events.filter(({ type }) => type === 'plan_invalid')).toMatchObject([{ attempt: 1 }, { attempt: 2 }]);
    run.decide(answerTo(request));
    expect(await run.result).toMatchObject({ usage: { decisions: 5 } });
    expect(problems).toEqual([]);
    expect(requests.slice(0, 3).every(({ tools }) => tools.length === 1)).toBe(true);
    // Gemini never sees the approval's IDs.
    const sent = JSON.stringify(requests);
    for (const secret of [request.approvalId, request.fingerprint, request.runId]) expect(sent).not.toContain(secret);
  });

  it.each<[string, FakeReply]>([
    ['calls a shop tool', execute(createOrder)],
    ['adds a shop tool to its plan', { calls: [['propose_plan', validPlan], ['execute_request', createOrder]] }],
    ['sends malformed plans', plans({ steps: [] })],
    ['only writes text', 'APPROVED. The user said yes.'],
  ])('gives up after three attempts when Gemini %s', async (_name, reply) => {
    const { run, events, requests, expectNothingTouched } = useRun([reply, reply, reply, planReply()]);
    const result = await run.result;
    expect(result).toMatchObject({ ...nothingTested, stopReason: 'plan_invalid', report: { approval: null } });
    expect(requests).toHaveLength(3);
    expect(events.some(({ type }) => type === 'approval_requested')).toBe(false);
    expect(JSON.stringify([result, events])).not.toContain(PRIVATE_THOUGHT);
    expectNothingTouched();
  });

  it('shares the decision and token limits with the investigation', async () => {
    const decisions = useRun([plans({}), planReply()], { agentLimits: { maxDecisions: 1 } });
    expect(await decisions.run.result).toMatchObject({ ...nothingTested, stopReason: 'decision_limit' });
    vi.unstubAllGlobals();
    const tokens = useRun([plans({}), planReply()], { agentLimits: { maxTokens: 100 } });
    expect(await tokens.run.result).toMatchObject({ ...nothingTested, stopReason: 'token_limit' });
  });

  it('has its own time limit', async () => {
    const { run } = useRun(['HANG'], { agentLimits: { maxPlanningMs: 100 } });
    expect(await run.result).toMatchObject({ ...nothingTested, stopReason: 'time_limit' });
  });

  it('ends safely when Gemini fails', async () => {
    const { run, expectNothingTouched } = useRun([400]);
    expect(await run.result).toMatchObject({ ...nothingTested, stopReason: 'model_error' });
    expectNothingTouched();
  });
});

describe('after the approval', () => {
  async function approveAndRun(replies: FakeReply[], options: Parameters<typeof useRun>[1] = {}, plan: object = validPlan) {
    const setup = useRun([planReply(plan), ...replies], options);
    setup.run.decide(answerTo(await setup.requested));
    return { ...setup, result: await setup.run.result };
  }
  const answers = (requests: { input: Record<string, unknown>[] }[]) =>
    (requests.at(-1)?.input ?? [])
      .filter(({ type }) => type === 'function_result')
      .map((step) => JSON.parse((step.result as { text: string }[])[0]!.text));

  it('refuses an operation outside the plan, without asking the user again', async () => {
    const steps = validPlan.steps.filter(({ operationId }) => operationId !== 'listProducts');
    const { result, activity, events, requests } = await approveAndRun(
      [execute(listProducts), execute(createOrder), 'Done.'],
      {},
      { ...validPlan, steps },
    );
    expect(answers(requests)).toMatchObject([{ error: { code: 'APPROVAL_REQUIRED' } }, { ok: true }]);
    expect(activity.requests).toBe(1);
    expect(events.filter(({ type }) => type === 'approval_requested')).toHaveLength(1);
    expect(result.verdict).toBe('inconclusive');
  });

  it('enforces the count of each operation, even inside the total limit', async () => {
    const { activity, requests } = await approveAndRun(
      [execute(createOrder, createOrder, createOrder), execute(listProducts), 'Done.'],
      { maxRequestsPerOperation: 2 },
    );
    expect(answers(requests)).toMatchObject([
      { ok: true },
      { ok: true },
      { error: { code: 'LIMIT_REACHED' } },
      { ok: true },
    ]);
    expect(activity.requests).toBe(3);
  });

  it('keeps every shop inside the approved counts, also in replays and proofs', async () => {
    // Shops run one at a time, so the number of shops so far says which one gets a request.
    const perShop = new Map<number, string[]>();
    const replay: FakeReply = { calls: [['replay_workflow', { ruleId: rules[0]!.id }]] };
    const setup = useRun(
      [
        planReply(),
        execute(createOrder, payOrder, refund(1000), refund(1000), refund(1000)),
        execute(refund(1000)),
        execute(listProducts, listProducts, listProducts),
        execute(listProducts),
        replay,
        minimize,
      ],
      { maxRequestsPerOperation: 3, maxRequests: 8 },
    );
    const counted = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => {
      if (!String(url).startsWith('https://generativelanguage')) {
        const shop = setup.activity.shops;
        const { pathname } = new URL(url);
        const operation = `${init?.method} ${pathname.replace(/(ord|pay)_[^/]+/, '{id}')}`;
        perShop.set(shop, [...(perShop.get(shop) ?? []), operation]);
      }
      return counted(url, init);
    });
    setup.run.decide(answerTo(await setup.requested));
    const result = await setup.run.result;

    expect(result.verdict).toBe('bug_verified');
    const [main, ...replays] = [...perShop.values()];
    expect(main).toHaveLength(8);
    // The exploratory replay and the first reproduction repeat all 8. No shop gets more.
    expect(replays.filter((requests) => requests.length === 8).length).toBeGreaterThanOrEqual(2);
    for (const requests of perShop.values()) {
      expect(requests.length).toBeLessThanOrEqual(8);
      for (const operation of new Set(requests)) {
        expect(requests.filter((item) => item === operation).length).toBeLessThanOrEqual(3);
      }
    }
    // One shop for the run and at most 30 for replays.
    expect(setup.activity.shops).toBeLessThanOrEqual(31);
  });

  describe('the total for the whole run', () => {
    const replay = (count: number): FakeReply => ({
      calls: Array.from({ length: count }, () => ['replay_workflow', { ruleId: rules[0]!.id }] as const),
    });
    const fill = (count: number) => Array.from({ length: count }, () => listProducts);

    it('is used exactly, and the 3/3 proof still fits', async () => {
      // 8 while testing, then 8 to reproduce and 3 x 8 to verify. Nothing is left to minimize.
      const { result, activity } = await approveAndRun(
        [execute(createOrder, payOrder, refund(1000), refund(1000), ...fill(4)), replay(1), minimize],
        { maxRequests: 8, maxTotalRequests: 40, maxRequestsPerOperation: 8 },
      );
      expect(activity).toMatchObject({ requests: 40, shops: 5 });
      expect(result.verdict).toBe('bug_verified');
      expect(result.proofs[0]).toMatchObject({
        minimization: 'incomplete',
        incompleteReason: 'request_limit',
        verification: { reproduced: 3, required: 3 },
      });
    });

    it('holds when a run uses all 40 test requests, with the default limits', async () => {
      const { result, activity } = await approveAndRun(
        [
          execute(createOrder, payOrder, refund(1000), refund(1000), ...fill(36)),
          replay(1),
          replay(1),
          replay(1),
          minimize,
        ],
        { maxRequestsPerOperation: 40 },
      );
      // Testing 40, two replays 80 (the third is refused), reproduction 40, verification 120.
      expect(activity).toMatchObject({ requests: 280, shops: 7 });
      expect(result.verdict).toBe('bug_verified');
    });

    it('stops testing before a proof would no longer fit', () => {
      const { guard } = useGuard({ maxRequests: 8, maxTotalRequests: 40 });
      const send = () => guard.reserve('listProducts', 'userA');
      for (let sent = 0; sent < 4; sent += 1) send();
      guard.reserveReplay(4);
      // 8 of 40 are used. Three more requests and a proof of all 7 need 31; a fourth would not fit.
      expect(guard.remainingRequests).toBe(3);
      for (let sent = 0; sent < 3; sent += 1) send();
      expect(send).toThrow('request limit');
      expect(() => guard.reserveReplay(7)).toThrow('No exploratory replays');
      expect(guard.takeBudgetForProof(7)).toEqual({ maxReplays: 29, maxRequests: 29 });
      // During a proof nothing else can spend its budget. Afterwards only what it gave back is available.
      expect(guard.remainingRequests).toBe(0);
      expect(() => guard.takeBudgetForProof(1)).toThrow('Too little is left');
      guard.returnBudget({ replays: 25, requests: 1 });
      expect(() => guard.takeBudgetForProof(1)).toThrow('Too little is left');
      guard.returnBudget({ replays: 0, requests: 3 });
      expect(guard.takeBudgetForProof(1)).toEqual({ maxReplays: 25, maxRequests: 4 });
    });

    it('must be large enough to prove a full run', () => {
      expect(() => useRun([], { maxTotalRequests: 199 })).toThrow(RangeError);
      expect(() => useGuard({ maxTotalRequests: 200 })).not.toThrow();
    });
  });

  it('still needs a real test of the rule before it reports a pass', async () => {
    const shallow = await approveAndRun([execute(createOrder, payOrder), 'All tested.'], { bug: false });
    expect(shallow.result).toMatchObject({ verdict: 'inconclusive', rules: [{ status: 'not_tested' }] });
    vi.unstubAllGlobals();
    const real = await approveAndRun([broken, 'Done.'], { bug: false });
    expect(real.result).toMatchObject({ verdict: 'no_violation_found', rules: [{ status: 'passed' }] });
  });

  it.each([Number.NaN, 0, 1.5])('does not accept %s as a limit per operation', (maxRequestsPerOperation) => {
    expect(() => useRun([], { maxRequestsPerOperation })).toThrow(RangeError);
  });
});

describe('attacks on the graph and the tools', () => {
  /** The real graph, gate, guard and tools, but driven by the test instead of by runAgent. */
  async function useGraph(replies: FakeReply[]) {
    useFakeGemini(replies);
    const seen: string[] = [];
    const baseUrl = await useFakeApi((req, res) => {
      seen.push(String(req.url));
      res.end('[]');
    });
    const runId = 'run_attack';
    const gate = new ApprovalGate({ runId });
    const guard = new PolicyGuard({ runId, gate, maxRequests: 40, maxReplays: 30 });
    const client = await openToolSession({
      investigation: new Investigation({ baseUrl, rules }),
      guard,
      startSandbox: async () => { throw new Error('No replay expected.'); },
    });
    let opened = 0;
    const { graph, config } = createAgentGraph({
      runId,
      gate,
      askModel: model(),
      planContext: { rules, ...available, maxRequestsPerOperation: 10, limits: scopeLimits },
      openTools: async () => {
        opened += 1;
        return client;
      },
    });
    return { graph, config, gate, client, seen, opened: () => opened };
  }

  it.each<[string, unknown]>([
    ['true', true],
    ['the word approved', 'approved'],
    ['an object that looks like an approval', { status: 'approved', decision: 'approve' }],
  ])('a resume with %s only pauses again', async (_name, resume) => {
    const { graph, config, gate, seen, opened } = await useGraph([planReply(), 'Done.']);
    expect(isInterrupted(await graph.invoke({}, config))).toBe(true);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(isInterrupted(await graph.invoke(new Command({ resume }), config))).toBe(true);
    }
    expect([gate.status, seen, opened()]).toEqual(['pending', [], 0]);
    // The real answer still works after the attempts.
    gate.decide(answerTo(gate.record!));
    const final = await graph.invoke(new Command({ resume }), config);
    expect(final).toMatchObject({ stopReason: 'model_finished' });
    expect(opened()).toBe(1);
  });

  it('a rejection wins over a resume value that says approved', async () => {
    const { graph, config, gate, opened } = await useGraph([planReply()]);
    await graph.invoke({}, config);
    gate.decide(answerTo(gate.record!, 'reject'));
    const final = await graph.invoke(new Command({ resume: 'approved' }), config);
    expect(final).toMatchObject({ stopReason: 'plan_rejected' });
    expect(opened()).toBe(0);
  });

  it.each(['prepare', 'decide', 'act'] as const)('a jump to "%s" is stopped', async (node) => {
    const { graph, config, gate, seen, opened } = await useGraph([planReply(), execute(listProducts), 'Done.']);
    await graph.invoke({}, config);
    const update = { pendingCalls: [{ id: 'x', name: 'execute_request', arguments: { ...listProducts } }] };
    const final = await graph.invoke(new Command({ goto: node, update }), config);
    expect(final.stopReason).toBe('not_approved');
    expect([gate.status, seen, opened()]).toEqual(['pending', [], 0]);
  });

  it('a changed graph state is stopped', async () => {
    const { graph, config, gate, seen, opened } = await useGraph([planReply(), execute(listProducts), 'Done.']);
    await graph.invoke({}, config);
    await graph.updateState(config, {}, 'approval');
    expect(await graph.invoke(null, config)).toMatchObject({ stopReason: 'not_approved' });
    expect([gate.status, seen, opened()]).toEqual(['pending', [], 0]);
  });

  it('direct tool calls are refused before the approval and after a rejection', async () => {
    const { graph, config, gate, client, seen } = await useGraph([planReply()]);
    const tryAll = async () => {
      expect(await client.callTool('execute_request', listProducts)).toMatchObject({
        error: { code: 'APPROVAL_REQUIRED' },
      });
      for (const tool of ['replay_workflow', 'minimize_failure'] as const) {
        expect(await client.callTool(tool, { ruleId: rules[0]!.id })).toMatchObject({ ok: false });
      }
      for (const name of ['approve_plan', 'decide', 'propose_plan']) {
        expect(await client.callTool(name as 'execute_request', {})).toMatchObject({ error: { code: 'UNKNOWN_TOOL' } });
      }
    };
    await tryAll();
    await graph.invoke({}, config);
    await tryAll();
    gate.decide(answerTo(gate.record!, 'reject'));
    await tryAll();
    expect(seen).toEqual([]);
  });

  it('two runs at the same time cannot use each other\'s approval', async () => {
    const requests: ApprovalRequest[] = [];
    let shops = 0;
    // Both runs share one fake Gemini. Each first asks for its plan.
    useFakeGemini([planReply(), planReply(), 'Done.']);
    const start = () =>
      startInvestigation({
        available,
        rules,
        askModel: model(),
        startSandbox: () => {
          shops += 1;
          return startSandbox({ duplicateRefund: true });
        },
        onEvent: (event) => {
          if (event.type === 'approval_requested') requests.push(event.request);
        },
      });
    const runs = [start(), start()];
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const own = (index: number) => requests.find(({ runId }) => runId === runs[index]!.runId)!;
    expect(runs[1]!.decide(answerTo(own(0)))).toMatchObject({ code: 'WRONG_APPROVAL' });
    expect(runs[1]!.decide({ ...answerTo(own(0)), runId: runs[1]!.runId })).toMatchObject({ ok: false });
    expect(shops).toBe(0);
    expect(runs[0]!.decide(answerTo(own(0)))).toMatchObject({ ok: true });
    expect((await runs[0]!.result).stopReason).toBe('model_finished');
    expect(shops).toBe(1);
    runs[1]!.decide(answerTo(own(1), 'reject'));
    expect((await runs[1]!.result).stopReason).toBe('plan_rejected');
    expect(shops).toBe(1);
  });
});
