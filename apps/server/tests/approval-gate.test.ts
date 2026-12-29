import { afterEach, describe, expect, it, vi } from 'vitest';
import { reviewPlan } from '../src/agent/plan.js';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import {
  APPROVAL_TTL_MS,
  ApprovalGate,
  describeLimits,
  fingerprintOf,
} from '../src/policy/approval-gate.js';
import { PolicyGuard } from '../src/policy/policy-guard.js';
import { answerTo, validPlan } from './approved-run.js';

afterEach(() => void vi.useRealTimers());

const limits = { maxRequests: 40, maxTotalRequests: 300, maxReplays: 30, maxDecisions: 25, maxToolCalls: 60, maxTokens: 9, maxDurationMs: 9 };
function makePlan(changes: Partial<typeof validPlan> = {}) {
  const review = reviewPlan(
    { calls: [{ id: 'a', name: 'propose_plan', arguments: { ...validPlan, ...changes } }] },
    {
      rules: [REFUND_WITHIN_PAYMENT],
      operationIds: operationIdSchema.options,
      actors: ['userA', 'userB'],
      maxRequestsPerOperation: 3,
      limits,
    },
  );
  if (!review.ok) throw new Error(review.problems.join());
  return review;
}
const { plan, scope } = makePlan();

function useGate(runId = 'run_1', options: { ttlMs?: number; signal?: AbortSignal } = {}) {
  const gate = new ApprovalGate({ runId, ...options });
  const guard = new PolicyGuard({ runId, gate, maxRequests: 40, maxReplays: 30, cancelled: options.signal });
  const refused = () => expect(() => guard.reserve('createOrder', 'userA')).toThrow();
  return { gate, guard, refused };
}

describe('the approval gate', () => {
  it('starts with no permission, and approves once', () => {
    const { gate, guard, refused } = useGate();
    refused();
    expect(gate.status).toBeNull();
    const request = gate.request(plan, scope);
    refused();
    expect(gate.decide(answerTo(request))).toEqual({ ok: true, status: 'approved' });
    expect(guard.reserve('createOrder', 'userA')).toBe(1);
    expect(gate.record).toMatchObject({ status: 'approved', decidedAt: expect.any(String) });
    gate.close();
    expect(gate.status).toBe('approved');
  });

  it.each(['approve', 'reject'] as const)('never changes after the first answer: %s', (first) => {
    const { gate } = useGate();
    const request = gate.request(plan, scope);
    gate.decide(answerTo(request, first));
    const { status, record } = gate;
    for (const decision of ['approve', 'reject'] as const) {
      expect(gate.decide(answerTo(request, decision))).toEqual({ ok: false, code: 'ALREADY_DECIDED', status });
    }
    expect(gate.record).toEqual(record);
  });

  it('gives nothing after a rejection', () => {
    const { gate, guard, refused } = useGate();
    gate.decide(answerTo(gate.request(plan, scope), 'reject'));
    refused();
    expect(() => guard.reserveReplay(1)).toThrow('no approved plan');
    expect(() => guard.takeBudgetForProof(1)).toThrow('no approved plan');
  });

  it.each<[string, (answer: Record<string, unknown>) => unknown, string]>([
    ['nothing', () => undefined, 'INVALID_DECISION'],
    ['true', () => true, 'INVALID_DECISION'],
    ['the word approve', () => 'approve', 'INVALID_DECISION'],
    ['no fingerprint', ({ fingerprint: _, ...rest }) => rest, 'INVALID_DECISION'],
    ['another decision word', (answer) => ({ ...answer, decision: 'approved' }), 'INVALID_DECISION'],
    ['a list of decisions', (answer) => ({ ...answer, decision: ['approve'] }), 'INVALID_DECISION'],
    ['extra limits', (answer) => ({ ...answer, limits: { maxRequests: 999 } }), 'INVALID_DECISION'],
    ['another run', (answer) => ({ ...answer, runId: 'run_2' }), 'WRONG_APPROVAL'],
    ['another approval', (answer) => ({ ...answer, approvalId: 'apr_other' }), 'WRONG_APPROVAL'],
    ['another fingerprint', (answer) => ({ ...answer, fingerprint: '0'.repeat(64) }), 'PLAN_CHANGED'],
  ])('refuses %s and keeps waiting', (_name, change, code) => {
    const { gate, refused } = useGate();
    const request = gate.request(plan, scope);
    expect(gate.decide(change({ ...answerTo(request) }))).toEqual({ ok: false, code, status: 'pending' });
    refused();
    // A bad answer must not stop the real user from answering.
    expect(gate.decide(answerTo(request))).toMatchObject({ ok: true });
  });

  it('has nothing to decide before a plan exists', () => {
    const answer = { runId: 'run_1', approvalId: 'x', fingerprint: 'x', decision: 'approve' };
    expect(useGate().gate.decide(answer)).toEqual({ ok: false, code: 'NOTHING_TO_DECIDE', status: null });
  });

  it('does not accept an approval from another run, even with the same plan', () => {
    const first = useGate('run_1');
    const second = useGate('run_2');
    const firstRequest = first.gate.request(plan, scope);
    const secondRequest = second.gate.request(plan, scope);
    expect(firstRequest.fingerprint).not.toBe(secondRequest.fingerprint);
    first.gate.decide(answerTo(firstRequest));
    expect(second.gate.decide(answerTo(firstRequest))).toMatchObject({ code: 'WRONG_APPROVAL' });
    expect(second.gate.decide({ ...answerTo(firstRequest), runId: 'run_2' })).toMatchObject({ ok: false });
    second.refused();
    // A guard that is given the gate of another run gets nothing either.
    const mixed = new PolicyGuard({ runId: 'run_2', gate: first.gate, maxRequests: 40, maxReplays: 30 });
    expect(() => mixed.reserve('createOrder', 'userA')).toThrow('no approved plan');
  });

  it('gives every changed plan, rule, user, count or limit another fingerprint', () => {
    const base = fingerprintOf('run_1', plan, scope);
    const [firstOperation, ...others] = scope.operations;
    const changed = [
      fingerprintOf('run_2', plan, scope),
      fingerprintOf('run_1', { ...plan, objective: 'Other.' }, scope),
      fingerprintOf('run_1', { ...plan, steps: plan.steps.toReversed() }, scope),
      fingerprintOf('run_1', plan, { ...scope, actors: ['userA', 'userB'] }),
      fingerprintOf('run_1', plan, { ...scope, rules: [] }),
      fingerprintOf('run_1', plan, { ...scope, operations: others }),
      fingerprintOf('run_1', plan, { ...scope, operations: [{ ...firstOperation!, maxRequests: 4 }, ...others] }),
      ...Object.keys(limits).map((name) =>
        fingerprintOf('run_1', plan, { ...scope, limits: { ...limits, [name]: 41 } }),
      ),
    ];
    expect(new Set([base, ...changed]).size).toBe(changed.length + 1);
    // Only content counts, not the order of the fields.
    const reordered = Object.fromEntries(Object.entries(scope).toReversed()) as unknown as typeof scope;
    expect(fingerprintOf('run_1', plan, reordered)).toBe(base);
  });

  it('accepts only one plan, and nobody can change it later', () => {
    const { gate, guard } = useGate();
    const own = structuredClone({ plan, scope });
    const request = gate.request(own.plan, own.scope);
    expect(() => gate.request(makePlan({ objective: 'Another plan.' }).plan, scope)).toThrow('already has a plan');
    own.scope.actors.push('userB');
    own.scope.operations[0]!.maxRequests = 999;
    gate.decide(answerTo(request));
    expect(() => guard.reserve('createOrder', 'userB')).toThrow('not approved');
    expect(() => request.scope.actors.push('userB')).toThrow(TypeError);
    expect(() => gate.grantFor('run_1')!.operations.pop()).toThrow(TypeError);
    expect(() => Object.assign(request, { fingerprint: 'x' })).toThrow(TypeError);
  });

  it('is refused by a guard whose limits are not the approved ones', () => {
    const { gate } = useGate();
    gate.decide(answerTo(gate.request(plan, scope)));
    for (const changed of [{ maxRequests: 41 }, { maxTotalRequests: 301 }, { maxReplays: 31 }]) {
      const guard = new PolicyGuard({ runId: 'run_1', gate, maxRequests: 40, ...changed });
      expect(() => guard.reserve('createOrder', 'userA')).toThrow('not the ones that were approved');
    }
  });

  it('says which part of the run each limit covers', () => {
    expect(describeLimits({ limits })).toEqual([
      'While testing: at most 40 requests, all in one new, disposable shop.',
      'To prove a bug: code may repeat the recorded requests in up to 30 more disposable shops.',
      'Whole run, testing and all repeats together: at most 300 requests.',
    ]);
  });

  it('expires after 10 minutes', async () => {
    vi.useFakeTimers();
    expect(APPROVAL_TTL_MS).toBe(600_000);
    const { gate, refused } = useGate();
    const request = gate.request(plan, scope);
    expect(Date.parse(request.expiresAt) - Date.parse(request.requestedAt)).toBe(600_000);
    vi.advanceTimersByTime(599_999);
    expect(gate.status).toBe('pending');
    vi.advanceTimersByTime(1);
    await gate.settled();
    expect(gate.status).toBe('expired');
    expect(gate.decide(answerTo(request))).toMatchObject({ code: 'ALREADY_DECIDED', status: 'expired' });
    refused();
  });

  it('does not accept a late answer when the timer is late too', () => {
    vi.useFakeTimers();
    const { gate, refused } = useGate();
    const request = gate.request(plan, scope);
    vi.setSystemTime(Date.parse(request.expiresAt));
    expect(gate.decide(answerTo(request))).toMatchObject({ ok: false, status: 'expired' });
    refused();
  });

  it('stays approved after the 10 minutes, once approved', () => {
    vi.useFakeTimers();
    const { gate } = useGate();
    gate.decide(answerTo(gate.request(plan, scope)));
    // A forgotten timer would keep the process alive.
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(700_000);
    expect(gate.status).toBe('approved');
  });

  it('is cancelled with its run, before or after the plan arrives', async () => {
    const waiting = new AbortController();
    const { gate, refused } = useGate('run_1', { signal: waiting.signal });
    const request = gate.request(plan, scope);
    waiting.abort();
    await gate.settled();
    expect(gate.decide(answerTo(request))).toMatchObject({ code: 'ALREADY_DECIDED', status: 'cancelled' });
    refused();

    const early = useGate('run_1', { signal: AbortSignal.abort() });
    early.gate.request(plan, scope);
    expect(early.gate.status).toBe('cancelled');
  });

  it('a cancellation after the approval stops the guard at once', () => {
    const controller = new AbortController();
    const { gate, guard } = useGate('run_1', { signal: controller.signal });
    gate.decide(answerTo(gate.request(plan, scope)));
    guard.reserve('createOrder', 'userA');
    controller.abort();
    expect(() => guard.reserve('createOrder', 'userA')).toThrow('cancelled');
    expect(() => guard.takeBudgetForProof(1)).toThrow('cancelled');
  });

  it.each([Number.NaN, 0, -1, 1.5, Infinity])('does not accept %s as a time limit', (ttlMs) => {
    expect(() => useGate('run_1', { ttlMs })).toThrow(RangeError);
  });
});
