import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAgent, type AgentEvent, type AgentLimits } from '../src/agent/agent.js';
import type { SandboxInvestigation } from '../src/agent/investigate-sandbox.js';
import { reviewPlan } from '../src/agent/plan.js';
import { writeInstructions, writePlanInstructions } from '../src/agent/prompt.js';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { createGeminiModel } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import type { ToolClient } from '../src/mcp/client.js';
import { startSandbox, type Sandbox } from '../src/mock-api/sandbox.js';
import { ApprovalGate, type ScopeLimits } from '../src/policy/approval-gate.js';
import { answerTo, planReply, runApproved, validPlan } from './approved-run.js';
import {
  FAKE_KEY,
  PRIVATE_THOUGHT,
  useFakeGemini,
  type FakeReply,
  type GeminiRequestBody,
} from './fake-gemini.js';
import { createOrder, listProducts, payOrder, readPayment, refund, useFakeApi } from './helpers.js';

const rules = [REFUND_WITHIN_PAYMENT];
const ruleId = REFUND_WITHIN_PAYMENT.id;
const available = { operationIds: operationIdSchema.options, actors: ['userA'] as const };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const execute = (...steps: object[]): FakeReply => ({
  calls: steps.map((step) => ['execute_request', step]),
});
const call = (name: string, args?: object): FakeReply => ({ calls: [[name, args]] });
const minimize = call('minimize_failure', { ruleId });

/** Approves a valid plan first, so the replies and requests here are only those after it. */
async function investigate(
  replies: Parameters<typeof useFakeGemini>[0],
  options: Partial<SandboxInvestigation> & { bug?: boolean; limits?: Partial<AgentLimits> } = {},
) {
  const gemini = useFakeGemini([planReply(), ...replies]);
  const events: AgentEvent[] = [];
  const sandboxes = { started: 0, closed: 0 };
  const start = options.startSandbox ?? (() => startSandbox({ duplicateRefund: options.bug ?? true }));
  const result = await runApproved({
    available,
    rules,
    askModel: createGeminiModel({ apiKey: FAKE_KEY, model: 'gemini-test', pacer: new RequestPacer(0), retryDelayMs: 1, rateLimitDelayMs: 10 }),
    agentLimits: options.limits,
    onEvent: (event) => events.push(event),
    ...options,
    startSandbox: async (): Promise<Sandbox> => {
      const sandbox = await start();
      sandboxes.started += 1;
      return {
        ...sandbox,
        close: async () => {
          sandboxes.closed += 1;
          await sandbox.close();
        },
      };
    },
  });
  expect(gemini.problems).toEqual([]);
  expect(sandboxes.closed).toBe(sandboxes.started);
  // The report is the only authority, so every caller sees its answer.
  expect(result.verdict).toBe(result.report.outcome);
  expect(result.rules).toEqual(result.report.rules);
  return { result, events, sandboxes, requests: gemini.requests.slice(1) };
}

/** What the tools answered after the request with this number. */
function resultsIn(request: GeminiRequestBody | undefined) {
  return (request?.input ?? [])
    .filter((step) => step.type === 'function_result')
    .map((step) => JSON.parse((step.result as { text: string }[])[0]!.text));
}

const findBug = [
  call('list_operations'),
  execute(createOrder),
  execute(payOrder),
  execute(refund(1000)),
  execute(refund(1000)),
  call('get_workflow_state'),
];

/** In a correct shop, the rule is then tested and "passed", so a careless verdict would be a pass. */
const tested = [execute(createOrder), execute(payOrder, refund(1000), refund(1000))];
const correct = { bug: false };

describe('a complete investigation', () => {
  it('proves the bug when Gemini finds it and asks for a proof', async () => {
    const { result, requests } = await investigate([...findBug, minimize]);
    expect(result).toMatchObject({
      verdict: 'bug_verified',
      stopReason: 'proof_verified',
      errorCode: null,
      rules: [{ status: 'violated' }],
      proofs: [{ status: 'verified', minimization: 'one_minimal', verification: { reproduced: 3 } }],
      usage: { decisions: 8, toolCalls: 7, totalTokens: 700 },
    });
    expect(result.proofs[0]?.steps.map((step) => step.operationId)).toEqual([
      'createOrder',
      'createPayment',
      'createRefund',
      'createRefund',
    ]);
    // Nothing is asked after the proof.
    expect(requests).toHaveLength(7);
  });

  it('uses values from real responses, as Gemini does', async () => {
    const id = (results: unknown[]) =>
      (results[0] as { output: { response: { body: { id: string } } } }).output.response.body.id;
    let paymentId = '';
    const { result } = await investigate([
      execute({ ...createOrder, capture: {} }),
      (results) => execute({ ...payOrder, pathParams: { id: id(results) }, capture: {} }),
      (results) => {
        paymentId = id(results);
        return execute({ ...refund(1000), pathParams: { id: paymentId } });
      },
      () => execute({ ...refund(1000), pathParams: { id: paymentId } }),
      minimize,
    ]);
    expect(result.verdict).toBe('bug_verified');
  });

  it('finds nothing in a correct shop, whatever Gemini claims', async () => {
    const { result, events } = await investigate([...findBug, minimize, 'I found a serious bug.'], {
      bug: false,
    });
    expect(result).toMatchObject({
      verdict: 'no_violation_found',
      stopReason: 'model_finished',
      rules: [{ status: 'passed' }],
      proofs: [],
      closingText: 'I found a serious bug.',
    });
    expect(events).toContainEqual({ type: 'tool', name: 'minimize_failure', result: 'NO_VIOLATION', ok: false, durationMs: expect.any(Number) });
  });

  const claim = 'I refunded it twice. The second refund was refused, so the rule is tested and passed.';
  it.each<[string, boolean, object[], string]>([
    ['no refund, correct shop', false, [], 'No refund request was sent'],
    ['no refund, buggy shop', true, [], 'No refund request was sent'],
    ['one partial refund, correct shop', false, [refund(400)], 'more than earlier refunds had left'],
    ['one partial refund, buggy shop', true, [refund(400)], 'more than earlier refunds had left'],
    ['refunds within the balance, buggy shop', true, [refund(400), refund(600)], 'more than earlier'],
    ['one refund above the whole payment, buggy shop', true, [refund(1500)], 'more than earlier'],
  ])('is inconclusive without a real test of the limit: %s', async (_name, bug, refunds, reason) => {
    const { result } = await investigate([execute(createOrder, payOrder, ...refunds), claim], { bug });
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      stopReason: 'model_finished',
      closingText: claim,
      rules: [{ status: 'not_tested', reason: expect.stringContaining(reason) }],
      report: { outcome: 'inconclusive', findings: [] },
    });
  });

  it('proves a violation that Gemini overlooked', async () => {
    const { result, events } = await investigate([...findBug, 'Everything looks correct.']);
    expect(result).toMatchObject({ verdict: 'bug_verified', stopReason: 'model_finished' });
    expect(events).toContainEqual({ type: 'fallback_proof', ruleId });
  });

  it('does not call an empty or unfinished investigation a pass', async () => {
    const empty = await investigate(['Nothing to test.']);
    expect(empty.result).toMatchObject({
      verdict: 'inconclusive',
      rules: [{ status: 'not_tested', reason: expect.stringContaining('No successful payment') }],
    });
    const cut = await investigate([execute(createOrder, payOrder), execute(refund(1000), refund(1000))], {
      bug: false,
      limits: { maxDecisions: 3 },
    });
    expect(cut.result).toMatchObject({
      verdict: 'inconclusive',
      stopReason: 'decision_limit',
      rules: [{ status: 'passed' }],
    });
  });

  it('reports a violation it could not prove', async () => {
    let started = 0;
    const { result } = await investigate([...findBug, minimize, 'Done.'], {
      // Only the investigated shop has the bug, so no replay can reproduce it.
      startSandbox: () => startSandbox({ duplicateRefund: ++started === 1 }),
    });
    expect(result).toMatchObject({
      verdict: 'violation_not_verified',
      proofs: [{ status: 'not_reproduced' }],
    });
    expect(result.proofs).toHaveLength(1);
  });
});

describe('a violation whose proof fails', () => {
  const violated = { ruleId, status: 'violated', violations: [] };
  const passed = { ruleId, status: 'passed' };
  const state = (rule: object) => ({ ok: true, output: { rules: [rule] } });
  const proof = (status: string) => ({ ok: true, output: { ruleId, status } });
  const refused = { ok: false, error: { code: 'LIMIT_REACHED', message: '' } };
  const broken = new Error('private connection detail');

  /** Gives each tool a fixed list of answers, to reach failures the real tools rarely have. */
  async function runWithTools(replies: FakeReply[], answers: Record<string, (object | Error)[]>) {
    const gemini = useFakeGemini([planReply(), ...replies]);
    const called: string[] = [];
    const tools = {
      listTools: async () => [],
      close: async () => {},
      callTool: async (name: string) => {
        called.push(name);
        const answer = answers[name]?.shift();
        if (!answer) throw new Error(`No answer left for ${name}.`);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    } as unknown as ToolClient;
    const askModel = createGeminiModel({ apiKey: FAKE_KEY, model: 'gemini-test', pacer: new RequestPacer(0) });
    const gate = new ApprovalGate({ runId: 'run_test' });
    const limits = { maxRequests: 40, maxTotalRequests: 300, maxReplays: 30, maxDecisions: 25, maxToolCalls: 60, maxTokens: 1, maxDurationMs: 1 };
    const result = await runAgent({
      runId: 'run_test',
      gate,
      planContext: { rules, ...available, maxRequestsPerOperation: 10, limits },
      openTools: async () => tools,
      askModel,
      onEvent: (event) => {
        if (event.type === 'approval_requested') gate.decide(answerTo(event.request));
      },
    });
    expect(gemini.problems).toEqual([]);
    return { result, proofCalls: called.filter((name) => name === 'minimize_failure').length };
  }

  it.each<[string, object | Error, string]>([
    ['loses its connection', broken, 'TOOL_CONNECTION_FAILED'],
    ['is refused', refused, 'LIMIT_REACHED'],
  ])('keeps the violation when the fallback proof %s', async (_name, answer, errorCode) => {
    const { result } = await runWithTools(['Done.'], {
      get_workflow_state: [state(violated)],
      minimize_failure: [answer],
    });
    expect(result).toMatchObject({ verdict: 'violation_not_verified', rules: [violated], errorCode });
    expect(JSON.stringify(result)).not.toContain('private connection detail');
  });

  it('keeps a violation seen earlier when all tools stop working', async () => {
    const { result } = await runWithTools([call('get_workflow_state'), minimize], {
      get_workflow_state: [state(violated), broken],
      minimize_failure: [broken],
    });
    expect(result).toMatchObject({
      verdict: 'violation_not_verified',
      stopReason: 'tool_error',
      rules: [violated],
    });
  });

  it('does not use an old pass when the final evidence cannot be read', async () => {
    const { result } = await runWithTools([call('get_workflow_state'), 'Done.'], {
      get_workflow_state: [state(passed), broken],
    });
    expect(result).toMatchObject({ verdict: 'inconclusive', stopReason: 'model_finished', rules: [] });
  });

  it('tries once more after an earlier inconclusive proof', async () => {
    const { result, proofCalls } = await runWithTools([minimize, 'Done.'], {
      get_workflow_state: [state(violated)],
      minimize_failure: [proof('inconclusive'), proof('verified')],
    });
    expect(proofCalls).toBe(2);
    expect(result.verdict).toBe('bug_verified');
  });

  it.each(['unstable', 'not_reproduced'])('does not question a clear "%s" on the same evidence', async (status) => {
    const { result, proofCalls } = await runWithTools([minimize, 'Done.'], {
      get_workflow_state: [state(violated)],
      minimize_failure: [proof(status), proof('verified')],
    });
    expect(proofCalls).toBe(1);
    expect(result.verdict).toBe('violation_not_verified');
  });

  it.each(['unstable', 'not_reproduced'])('tries again after "%s" when there is new evidence', async (status) => {
    const { result, proofCalls } = await runWithTools([minimize, execute(createOrder), 'Done.'], {
      execute_request: [{ ok: true, output: { response: { status: 201 } } }],
      get_workflow_state: [state(violated)],
      minimize_failure: [proof(status), proof('verified')],
    });
    expect(proofCalls).toBe(2);
    expect(result.verdict).toBe('bug_verified');
  });

  it('recovers through the real tools when the first proof has technical problems', async () => {
    let started = 0;
    const { result } = await investigate([...findBug, minimize, 'Done.'], {
      startSandbox: async () => {
        started += 1;
        // The run uses the first sandbox. The first proof's only replay gets the second.
        if (started === 2) throw new Error('No free port.');
        return startSandbox({ duplicateRefund: true });
      },
    });
    expect(result.proofs.map(({ status }) => status)).toEqual(['inconclusive', 'verified']);
    expect(result).toMatchObject({ verdict: 'bug_verified', stopReason: 'model_finished' });
  });
});

describe('several tool calls in one reply', () => {
  it('runs them in order and returns every result', async () => {
    const { result, requests } = await investigate([
      execute(createOrder, payOrder, refund(1000), refund(1000)),
      minimize,
    ]);
    expect(resultsIn(requests[1]).map((item) => item.output.step)).toEqual([1, 2, 3, 4]);
    expect(result.verdict).toBe('bug_verified');
  });

  it('skips the rest after a failure, so Gemini can choose again', async () => {
    const { result, requests } = await investigate(
      [execute(createOrder, readPayment, payOrder, refund(1000)), 'Done.'],
      { bug: false },
    );
    expect(resultsIn(requests[1])).toMatchObject([
      { ok: true },
      { ok: false, error: { code: 'UNKNOWN_BINDING' } },
      { ok: false, error: { code: 'SKIPPED' } },
      { ok: false, error: { code: 'SKIPPED' } },
    ]);
    expect(result.usage.toolCalls).toBe(2);
  });

  it('stops in the middle of a reply at the tool call limit', async () => {
    const { result, events } = await investigate(
      [execute(listProducts, listProducts, listProducts, listProducts)],
      { limits: { maxToolCalls: 2 } },
    );
    expect(result).toMatchObject({ stopReason: 'tool_call_limit', usage: { toolCalls: 2 } });
    expect(events.filter((event) => event.type === 'tool')).toHaveLength(2);
  });
});

describe('limits', () => {
  it('stops at the decision limit and still proves what was found', async () => {
    const { result, requests } = await investigate(findBug, { limits: { maxDecisions: 6 } });
    expect(requests).toHaveLength(5);
    expect(result).toMatchObject({ stopReason: 'decision_limit', verdict: 'bug_verified' });
  });

  it('stops asking once the token limit is reached', async () => {
    const { result, requests } = await investigate(findBug, { limits: { maxTokens: 150 } });
    expect(requests).toHaveLength(2);
    expect(result).toMatchObject({ stopReason: 'token_limit', usage: { totalTokens: 200 } });
  });

  it('cancels a slow Gemini request when the run is out of time', async () => {
    const { result } = await investigate([execute(createOrder), 'HANG'], {
      limits: { maxDurationMs: 1_000 },
    });
    expect(result).toMatchObject({ stopReason: 'time_limit', errorCode: null });
    expect(result.usage.durationMs).toBeLessThan(3_000);
  });

  it('starts no further tool call when the run is out of time', async () => {
    // Slow but successful: after a failure, the later calls would be skipped anyway.
    const baseUrl = await useFakeApi((_req, res) => {
      setTimeout(() => res.end('[]'), 600);
    });
    const { result, events } = await investigate([execute(listProducts, listProducts, listProducts)], {
      startSandbox: async () => ({ id: 'slow', baseUrl, close: async () => {} }),
      limits: { maxDurationMs: 300 },
    });
    expect(events.filter((event) => event.type === 'tool')).toMatchObject([{ result: '200' }]);
    expect(result.stopReason).toBe('time_limit');
  });

  it('can use every decision without hitting the LangGraph step limit', async () => {
    const replies = Array.from({ length: 24 }, () => call('get_workflow_state'));
    const { result } = await investigate(replies);
    expect(result).toMatchObject({ stopReason: 'decision_limit', usage: { decisions: 25 } });
  });

  it.each([0, Number.NaN, 1.5])('does not accept %s as a limit', async (maxDecisions) => {
    await expect(investigate([], { limits: { maxDecisions } })).rejects.toThrow(RangeError);
  });
});

describe('Gemini problems', () => {
  it('tries again after a temporary error, without changing the conversation', async () => {
    const { result, requests } = await investigate([...findBug.slice(0, 2), 503, 503, ...findBug.slice(2), minimize]);
    expect(result).toMatchObject({ verdict: 'bug_verified', usage: { decisions: 8 } });
    expect(requests).toHaveLength(9);
    expect(requests[3]).toEqual(requests[2]);
  });

  it('shares three retries across the whole run', async () => {
    const { result, requests } = await investigate([503, 503, execute(createOrder), 503, 503]);
    expect(requests).toHaveLength(5);
    expect(result).toMatchObject({ stopReason: 'model_error', errorCode: 'GEMINI_UNAVAILABLE' });
  });

  it.each([
    [400, 'GEMINI_REJECTED'],
    [429, 'GEMINI_RATE_LIMITED'],
  ])('does not repeat a request after status %i', async (status, errorCode) => {
    const { result, requests } = await investigate([status]);
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ verdict: 'inconclusive', stopReason: 'model_error', errorCode });
  });

  it('still proves the violation when Gemini fails after finding it', async () => {
    const { result } = await investigate([...findBug, 429]);
    expect(result).toMatchObject({ verdict: 'bug_verified', stopReason: 'model_error' });
  });

  const usage = { total_tokens: 1 };
  const output = (text: string) => ({ type: 'model_output', content: [{ type: 'text', text }] });

  it.each<[string, object]>([
    ['no steps', { status: 'completed', steps: [], usage }],
    ['only a thought', { status: 'completed', steps: [{ type: 'thought', signature: 'x' }], usage }],
    ['only spaces', { status: 'completed', steps: [output(' \n ')], usage }],
    ['an action but no call', { status: 'requires_action', steps: [], usage }],
    ['an action, text and no call', { status: 'requires_action', steps: [output('Done.')], usage }],
    ['an unfinished status', { status: 'incomplete', steps: [output('Done.')], usage }],
    ['no steps field', { status: 'completed', usage }],
    ['a body that is not an object', []],
  ])('never treats a reply with %s as a finished investigation', async (_name, exactBody) => {
    const { result } = await investigate([...tested, { exactBody }], correct);
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      stopReason: 'model_error',
      errorCode: 'GEMINI_BAD_RESPONSE',
      rules: [{ status: 'passed' }],
      closingText: null,
    });
  });

  it.each<[string, FakeReply, string]>([
    ['does not answer in time', 'HANG', 'GEMINI_TIMEOUT'],
    ['cannot be reached', 'OFFLINE', 'GEMINI_UNREACHABLE'],
  ])('is inconclusive when Gemini %s, but still proves a violation', async (_name, reply, errorCode) => {
    const model = () => createGeminiModel({ apiKey: FAKE_KEY, model: 'gemini-test', pacer: new RequestPacer(0), timeoutMs: 200 });
    const early = await investigate([...tested, reply], { ...correct, askModel: model() });
    expect(early.result).toMatchObject({ verdict: 'inconclusive', stopReason: 'model_error', errorCode });
    expect(early.requests).toHaveLength(3);
    expect(JSON.stringify([early.result, early.events])).not.toContain(FAKE_KEY);

    vi.unstubAllGlobals();
    const late = await investigate([...findBug, reply], { askModel: model() });
    expect(late.result).toMatchObject({ verdict: 'bug_verified', stopReason: 'model_error', errorCode });
  });

  it.each<[string, object]>([
    ['no token count', { status: 'completed', steps: [] }],
    ['an unfinished reply', { status: 'incomplete', steps: [], usage: { total_tokens: 1 } }],
    [
      'two calls with one ID',
      {
        status: 'requires_action',
        steps: [1, 2].map(() => ({ type: 'function_call', id: 'a', name: 'x', arguments: {} })),
        usage: { total_tokens: 1 },
      },
    ],
    [
      'arguments that are not an object',
      {
        status: 'requires_action',
        steps: [{ type: 'function_call', id: 'a', name: 'x', arguments: 'text' }],
        usage: { total_tokens: 1 },
      },
    ],
  ])('refuses a reply with %s', async (_name, body) => {
    vi.stubGlobal('fetch', async () => Response.json(body));
    const askModel = createGeminiModel({ apiKey: FAKE_KEY, model: 'gemini-test', pacer: new RequestPacer(0) });
    const request = { instructions: '', conversation: [], tools: [], signal: AbortSignal.timeout(1_000) };
    await expect(askModel(request)).rejects.toMatchObject({ code: 'GEMINI_BAD_RESPONSE' });
  });
});

describe('Gemini limits', () => {
  const limited = (error: object, headers?: Record<string, string>): FakeReply => ({
    status: 429,
    error,
    headers,
  });
  const perMinute = limited({ code: 'rate_limit_exceeded', message: 'Too many requests per minute.' });
  const daily = limited({ code: 'quota_exceeded', message: 'You have exceeded your daily quota.' });

  it('waits and continues after a temporary limit, without using a decision', async () => {
    const { result, requests, events } = await investigate([...findBug, perMinute, perMinute, minimize]);
    expect(result).toMatchObject({
      verdict: 'bug_verified',
      rateLimit: null,
      usage: { decisions: 8 },
    });
    expect(requests).toHaveLength(9);
    expect(requests[7]).toEqual(requests[6]);
    expect(events.filter((event) => event.type === 'retry')).toMatchObject([
      { errorCode: 'GEMINI_RATE_LIMITED', rateLimit: { limit: 'temporary' } },
      { errorCode: 'GEMINI_RATE_LIMITED', rateLimit: { limit: 'temporary' } },
    ]);
  });

  it('gives up after three retries, waiting longer each time, and is inconclusive', async () => {
    const { result, requests, events } = await investigate(
      [...tested, ...Array(10).fill(perMinute)],
      correct,
    );
    expect(requests).toHaveLength(2 + 4);
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      stopReason: 'model_error',
      errorCode: 'GEMINI_RATE_LIMITED',
      rules: [{ status: 'passed' }],
      rateLimit: {
        limit: 'temporary',
        providerCode: 'rate_limit_exceeded',
        providerMessage: 'Too many requests per minute.',
        retryAfterMs: null,
      },
    });
    const waits = events.flatMap((event) => (event.type === 'retry' ? [event.waitMs] : []));
    expect(waits).toHaveLength(3);
    [10, 20, 40].forEach((base, index) => {
      expect(waits[index]).toBeGreaterThanOrEqual(base);
      expect(waits[index]).toBeLessThanOrEqual(base * 1.1 + 1);
    });
  });

  it('shares the three retries between both kinds of temporary error', async () => {
    const { result, requests } = await investigate(
      [503, perMinute, 503, ...tested, perMinute],
      correct,
    );
    expect(requests).toHaveLength(6);
    expect(result).toMatchObject({ verdict: 'inconclusive', errorCode: 'GEMINI_RATE_LIMITED' });
  });

  it('never retries a used-up daily quota, even if a delay is given', async () => {
    const { result, requests, events } = await investigate([
      ...tested,
      limited(
        { code: 'quota_exceeded', message: 'You have exceeded your daily quota.' },
        { 'retry-after': '1' },
      ),
    ], correct);
    expect(requests).toHaveLength(3);
    expect(events.some((event) => event.type === 'retry')).toBe(false);
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      stopReason: 'model_error',
      errorCode: 'GEMINI_QUOTA_EXHAUSTED',
      rateLimit: { limit: 'daily', providerCode: 'quota_exceeded' },
    });
  });

  it('still proves a violation found before the quota ran out', async () => {
    const { result } = await investigate([...findBug, daily]);
    expect(result).toMatchObject({
      verdict: 'bug_verified',
      stopReason: 'model_error',
      errorCode: 'GEMINI_QUOTA_EXHAUSTED',
    });
  });

  it('retries an unclear limit only when Google says how long to wait', async () => {
    const unclear = { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource exhausted.' };
    const stopped = await investigate([limited(unclear)]);
    expect(stopped.requests).toHaveLength(1);
    expect(stopped.result.rateLimit).toMatchObject({
      limit: 'unknown',
      providerCode: 'RESOURCE_EXHAUSTED',
    });
    const details = [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0.2s' }];
    const waited = await investigate([limited({ ...unclear, details }), 'Done.']);
    expect(waited.requests).toHaveLength(2);
    expect(waited.result.usage.durationMs).toBeGreaterThanOrEqual(190);
  });

  it('does not wait longer than a minute', async () => {
    const { requests, result } = await investigate([
      limited({ code: 'rate_limit_exceeded', message: '' }, { 'retry-after': '61' }),
    ]);
    expect(requests).toHaveLength(1);
    expect(result.rateLimit).toMatchObject({ limit: 'temporary', retryAfterMs: 61_000 });
  });

  it('stops waiting when the run is out of time', async () => {
    const { requests, result } = await investigate(
      [limited({ code: 'rate_limit_exceeded', message: '' }, { 'retry-after': '30' })],
      { limits: { maxDurationMs: 300 } },
    );
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ verdict: 'inconclusive', stopReason: 'time_limit' });
    expect(result.usage.durationMs).toBeLessThan(3_000);
  });
});

describe('safety', () => {
  it('tells Gemini which field is wrong, and shows only the field name', async () => {
    const bad = { ...createOrder, capture: { inventedName: 'invented value' }, inventedField: 1 };
    const { requests, events } = await investigate([execute(bad), 'Done.']);
    const [answer] = resultsIn(requests[1]);
    expect(answer.error.fields).toMatchObject([{ field: 'capture' }, { field: '(other)' }]);
    expect(JSON.stringify([answer, events])).not.toContain('invented');
    expect(events).toContainEqual({
      type: 'tool',
      name: 'execute_request',
      result: 'INVALID_INPUT',
      invalidFields: ['capture', '(other)'],
      ok: false,
      durationMs: expect.any(Number),
    });
  });

  it.each<[string, object, string]>([
    ['an unknown tool', { calls: [['run_shell', { command: 'dir' }]] }, 'UNKNOWN_TOOL'],
    ['a URL', execute({ ...listProducts, url: 'http://example.com' }) as object, 'INVALID_INPUT'],
    ['another user', execute({ ...listProducts, actor: 'userB' }) as object, 'APPROVAL_REQUIRED'],
  ])('refuses %s and lets Gemini continue', async (_name, reply, code) => {
    const { requests, result } = await investigate([reply as FakeReply, 'Done.']);
    expect(resultsIn(requests[1])).toMatchObject([{ ok: false, error: { code } }]);
    expect(result.stopReason).toBe('model_finished');
  });

  it.each(['secret \u001b[31m\u0007text', '<img src=x>', 'constructor', 'x'.repeat(10_000)])(
    'never shows an invented tool name in an event (%#)',
    async (name) => {
      const { requests, events } = await investigate([{ calls: [[name]] }, 'Done.']);
      expect(resultsIn(requests[1])).toMatchObject([{ error: { code: 'UNKNOWN_TOOL' } }]);
      expect(events.filter((event) => event.type === 'tool')).toEqual([
        { type: 'tool', name: 'unknown_tool', result: 'UNKNOWN_TOOL', ok: false, durationMs: expect.any(Number) },
      ]);
    },
  );

  it('sends no address, key, setting or hint about the bug to Gemini', async () => {
    const { requests } = await investigate([...findBug, minimize]);
    const sent = JSON.stringify(requests);
    for (const secret of ['127.0.0.1', 'localhost', FAKE_KEY, 'duplicateRefund', 'sandbox', 'sbx_']) {
      expect(sent.toLowerCase()).not.toContain(secret.toLowerCase());
    }
    expect(requests.every((request) => request.store === false)).toBe(true);
    expect(requests[0]?.tools.map((tool) => tool.name)).toHaveLength(5);
  });

  it('explains the rule without suggesting how to break it', () => {
    const context = { rules, ...available, maxRequestsPerOperation: 10, limits: {} as ScopeLimits };
    const review = reviewPlan({ calls: [{ id: '1', name: 'propose_plan', arguments: { ...validPlan } }] }, context);
    if (!review.ok) throw new Error('The plan should be valid.');
    for (const text of [writePlanInstructions(context), writeInstructions(review.scope)]) {
      expect(text).toContain(ruleId);
      expect(text).toContain('must never exceed the payment amount');
      expect(text.toLowerCase()).not.toMatch(/twice|duplicate|repeat|again|second|double|same request|two refunds/);
    }
  });

  it('keeps private reasoning and signatures out of results, events and logs', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    const { result, events, requests } = await investigate([...findBug, 'Done.']);
    // The conversation has it, or this test would prove nothing.
    expect(JSON.stringify(requests.at(-1))).toContain(PRIVATE_THOUGHT);
    const visible = JSON.stringify([result, events, logs.map((log) => log.mock.calls)]);
    expect(visible).not.toContain(PRIVATE_THOUGHT);
    expect(visible).not.toContain('signature');
    expect(visible).not.toContain(FAKE_KEY);
  });

  it('refuses to run while LangSmith tracing is on', async () => {
    vi.stubEnv('LANGSMITH_TRACING', 'true');
    await expect(investigate([])).rejects.toThrow('LangSmith');
  });
});
