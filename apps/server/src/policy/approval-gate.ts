import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { InvestigationPlan } from '../agent/plan.js';
import type { MockUser, OperationId } from '../contracts/shop-api.js';
import type { InvariantRule } from '../engine/invariants.js';

export const APPROVAL_TTL_MS = 10 * 60_000;

/** Written by the backend. Gemini cannot propose, change or raise any of these. */
export interface ScopeLimits {
  /** While testing only. Replays and proofs are not part of it. */
  maxRequests: number;
  /** The whole run: testing, replays and proofs, in every shop. */
  maxTotalRequests: number;
  maxReplays: number;
  maxDecisions: number;
  maxToolCalls: number;
  maxTokens: number;
  maxDurationMs: number;
}

/** What an approval allows. Exact request values are not part of it. */
export interface ApprovalScope {
  rules: (InvariantRule & { description: string })[];
  /** Each of these users may use each of the operations. */
  actors: MockUser[];
  operations: {
    operationId: OperationId;
    method: string;
    path: string;
    changesState: boolean;
    /** While testing only. Replays repeat recorded requests and count toward maxTotalRequests. */
    maxRequests: number;
  }[];
  limits: ScopeLimits;
}

/** The limits in words, so every approval screen says what each number covers. */
export function describeLimits({ limits }: Pick<ApprovalScope, 'limits'>): string[] {
  const { maxRequests, maxTotalRequests, maxReplays } = limits;
  return [
    `While testing: at most ${maxRequests} requests, all in one new, disposable shop.`,
    `To prove a bug: code may repeat the recorded requests in up to ${maxReplays} more disposable shops.`,
    `Whole run, testing and all repeats together: at most ${maxTotalRequests} requests.`,
  ];
}

/** Everything the user needs to decide. Plain data, so any store can keep it. */
export interface ApprovalRequest {
  approvalId: string;
  runId: string;
  /** SHA-256 of the run ID, the plan and the scope. */
  fingerprint: string;
  plan: InvestigationPlan;
  scope: ApprovalScope;
  requestedAt: string;
  expiresAt: string;
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';

export interface ApprovalRecord extends ApprovalRequest {
  status: ApprovalStatus;
  decidedAt: string | null;
}

/** Repeats what the user saw, so an answer cannot apply to another run or plan. */
const decisionSchema = z.strictObject({
  runId: z.string(),
  approvalId: z.string(),
  fingerprint: z.string(),
  decision: z.enum(['approve', 'reject']),
});
export type ApprovalDecision = z.infer<typeof decisionSchema>;

export type DecisionResult =
  | { ok: true; status: ApprovalStatus }
  | {
      ok: false;
      code: 'INVALID_DECISION' | 'NOTHING_TO_DECIDE' | 'WRONG_APPROVAL' | 'PLAN_CHANGED' | 'ALREADY_DECIDED';
      status: ApprovalStatus | null;
    };

/** JSON with sorted keys, so equal content always gives the same text. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
}

export const fingerprintOf = (runId: string, plan: InvestigationPlan, scope: ApprovalScope): string =>
  createHash('sha256').update(canonicalJson({ runId, plan, scope })).digest('hex');

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/**
 * The only place that can allow a run to act. One gate serves one run and one plan.
 *
 * A request goes from pending to approved, rejected, expired or cancelled exactly once.
 * There is no `await` between checking and changing the status, so the first answer wins.
 * The agent never receives this object's decide method or the approval's IDs.
 */
export class ApprovalGate {
  readonly runId: string;
  readonly #ttlMs: number;
  readonly #signal: AbortSignal | undefined;
  readonly #settled: Promise<void>;
  #resolveSettled = () => {};
  #request: ApprovalRequest | null = null;
  #status: ApprovalStatus = 'pending';
  #decidedAt: string | null = null;
  #timer: NodeJS.Timeout | undefined;
  readonly #onAbort = () => this.#settle('cancelled');

  constructor(options: { runId: string; ttlMs?: number; signal?: AbortSignal }) {
    const { runId, ttlMs = APPROVAL_TTL_MS, signal } = options;
    if (!Number.isInteger(ttlMs) || ttlMs < 1) {
      throw new RangeError('The approval time must be a whole number of 1 or more.');
    }
    this.runId = runId;
    this.#ttlMs = ttlMs;
    this.#signal = signal;
    this.#settled = new Promise((resolve) => (this.#resolveSettled = resolve));
  }

  /** Null until a plan was submitted. */
  get status(): ApprovalStatus | null {
    return this.#request && this.#status;
  }

  get record(): ApprovalRecord | null {
    return this.#request && { ...this.#request, status: this.#status, decidedAt: this.#decidedAt };
  }

  /** Submits the validated plan. Works once: another plan needs another run and approval. */
  request(plan: InvestigationPlan, scope: ApprovalScope): ApprovalRequest {
    if (this.#request) throw new Error('This run already has a plan.');
    // Copied and frozen, so nothing can change what the user is looking at.
    const content = deepFreeze(structuredClone({ plan, scope }));
    const now = Date.now();
    this.#request = Object.freeze({
      approvalId: `apr_${randomUUID()}`,
      runId: this.runId,
      fingerprint: fingerprintOf(this.runId, content.plan, content.scope),
      ...content,
      requestedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.#ttlMs).toISOString(),
    });
    if (this.#signal?.aborted) {
      this.#settle('cancelled');
    } else {
      this.#signal?.addEventListener('abort', this.#onAbort, { once: true });
      this.#timer = setTimeout(() => this.#settle('expired'), this.#ttlMs);
    }
    return this.#request;
  }

  /** Records the user's answer. The input is untrusted. A wrong answer changes nothing. */
  decide(input: unknown): DecisionResult {
    const refuse = (code: Extract<DecisionResult, { ok: false }>['code']): DecisionResult => ({
      ok: false,
      code,
      status: this.status,
    });
    const answer = decisionSchema.safeParse(input);
    if (!answer.success) return refuse('INVALID_DECISION');
    if (!this.#request) return refuse('NOTHING_TO_DECIDE');
    const { runId, approvalId, fingerprint, decision } = answer.data;
    if (runId !== this.runId || approvalId !== this.#request.approvalId) return refuse('WRONG_APPROVAL');
    if (fingerprint !== this.#request.fingerprint) return refuse('PLAN_CHANGED');
    // A busy process can run its timers late, so the clock is checked too.
    if (Date.now() >= Date.parse(this.#request.expiresAt)) this.#settle('expired');
    if (this.#status !== 'pending') return refuse('ALREADY_DECIDED');
    this.#settle(decision === 'approve' ? 'approved' : 'rejected');
    return { ok: true, status: this.#status };
  }

  /** Resolves when the request is no longer pending. */
  settled(): Promise<void> {
    return this.#settled;
  }

  /** The approved scope, or null if this run has no approval. */
  grantFor(runId: string): ApprovalScope | null {
    if (!this.#request || this.#status !== 'approved' || runId !== this.runId) return null;
    return this.#request.scope;
  }

  /** Ends a request that nobody can answer any more, and stops its timer. */
  close(): void {
    if (this.#request) this.#settle('cancelled');
  }

  #settle(status: Exclude<ApprovalStatus, 'pending'>): void {
    if (this.#status !== 'pending') return;
    this.#status = status;
    this.#decidedAt = new Date().toISOString();
    clearTimeout(this.#timer);
    this.#signal?.removeEventListener('abort', this.#onAbort);
    this.#resolveSettled();
  }
}
