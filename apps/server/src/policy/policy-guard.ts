import type { MockUser, OperationId } from '../contracts/shop-api.js';
import { DEFAULT_MAX_REPLAYS, MIN_PROOF_REPLAYS } from '../engine/proof.js';
import type { ApprovalGate, ApprovalScope } from './approval-gate.js';

/** Every request of a run, in every shop. Leaves room to minimize after 40 requests and a proof. */
export const DEFAULT_MAX_TOTAL_REQUESTS = 300;

export type PolicyErrorCode = 'APPROVAL_REQUIRED' | 'LIMIT_REACHED' | 'RUN_CANCELLED';

/** The backend refused an action. The message is safe to show to the agent. */
export class PolicyError extends Error {
  constructor(
    readonly code: PolicyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PolicyError';
  }
}

export interface PolicyGuardOptions {
  runId: string;
  /** Asked again before every action. The guard has no way to approve anything itself. */
  gate: Pick<ApprovalGate, 'grantFor'>;
  /** Requests while testing, in the run's own shop. */
  maxRequests: number;
  /** All requests of the run: testing, replays and proofs together. */
  maxTotalRequests?: number;
  maxReplays?: number;
  cancelled?: AbortSignal;
}

/**
 * Enforces approval, cancellation and the request and replay limits for one run.
 *
 * The backend owns this object. The agent only has the MCP client, so it cannot
 * approve its own actions or raise the limit. Nothing is approved at the start.
 */
export class PolicyGuard {
  readonly #runId: string;
  readonly #gate: PolicyGuardOptions['gate'];
  readonly #maxRequests: number;
  readonly #maxTotalRequests: number;
  readonly #maxReplays: number;
  readonly #cancelled: AbortSignal | undefined;
  readonly #usedByOperation = new Map<OperationId, number>();
  /** Requests while testing. */
  #used = 0;
  /** Requests of the whole run. Replays are counted in full before they start. */
  #totalUsed = 0;
  #remainingReplays: number;

  constructor(options: PolicyGuardOptions) {
    const { runId, gate, maxRequests, cancelled } = options;
    const { maxReplays = DEFAULT_MAX_REPLAYS, maxTotalRequests = DEFAULT_MAX_TOTAL_REQUESTS } = options;
    // NaN would make every comparison false and silently remove the limit.
    for (const limit of [maxRequests, maxTotalRequests, maxReplays]) {
      if (!Number.isInteger(limit) || limit < 0) {
        throw new RangeError('Limits must be whole numbers of 0 or more.');
      }
    }
    if (maxTotalRequests < maxRequests * (1 + MIN_PROOF_REPLAYS)) {
      throw new RangeError('The total request limit is too small to prove a full run.');
    }
    this.#runId = runId;
    this.#gate = gate;
    this.#maxRequests = maxRequests;
    this.#maxTotalRequests = maxTotalRequests;
    this.#maxReplays = maxReplays;
    this.#remainingReplays = maxReplays;
    this.#cancelled = cancelled;
  }

  /** Each new request also needs room in the total to be repeated by one complete proof. */
  get remainingRequests(): number {
    const provable = Math.floor((this.#totalLeft - this.#proofReserve) / (1 + MIN_PROOF_REPLAYS));
    return Math.max(0, Math.min(this.#maxRequests - this.#used, provable));
  }

  get #totalLeft(): number {
    return this.#maxTotalRequests - this.#totalUsed;
  }

  /** What one complete proof of all requests so far needs at least. */
  get #proofReserve(): number {
    return this.#used * MIN_PROOF_REPLAYS;
  }

  get remainingReplays(): number {
    return this.#remainingReplays;
  }

  /** The scope the user approved for this run, or a refusal. */
  #requireGrant(): ApprovalScope {
    if (this.#cancelled?.aborted) {
      throw new PolicyError('RUN_CANCELLED', 'This run was cancelled.');
    }
    const scope = this.#gate.grantFor(this.#runId);
    if (!scope) throw new PolicyError('APPROVAL_REQUIRED', 'This run has no approved plan.');
    const { maxRequests, maxTotalRequests, maxReplays } = scope.limits;
    if (
      maxRequests !== this.#maxRequests ||
      maxTotalRequests !== this.#maxTotalRequests ||
      maxReplays !== this.#maxReplays
    ) {
      throw new PolicyError('APPROVAL_REQUIRED', 'The limits are not the ones that were approved.');
    }
    return scope;
  }

  /** Every request, replay and proof passes this check first. */
  checkApproval(operationId: OperationId, actor: MockUser): ApprovalScope['operations'][number] {
    const { operations, actors } = this.#requireGrant();
    const operation = operations.find((item) => item.operationId === operationId);
    if (!operation) {
      throw new PolicyError('APPROVAL_REQUIRED', `Operation ${operationId} is not approved.`);
    }
    if (!actors.includes(actor)) {
      throw new PolicyError('APPROVAL_REQUIRED', `Actor ${actor} is not approved.`);
    }
    return operation;
  }

  /**
   * Checks one request and reserves its place in the budget before it is sent.
   * There is no `await` here, so parallel calls cannot share the last place.
   * Returns the request's number in this run.
   */
  reserve(operationId: OperationId, actor: MockUser): number {
    const { maxRequests } = this.checkApproval(operationId, actor);
    if (this.remainingRequests <= 0) {
      throw new PolicyError('LIMIT_REACHED', 'The request limit for this run was reached.');
    }
    const used = this.#usedByOperation.get(operationId) ?? 0;
    // Written this way round so that a limit that is not a number allows nothing.
    if (!(used < maxRequests)) {
      throw new PolicyError('LIMIT_REACHED', `Operation ${operationId} reached its limit of ${maxRequests}.`);
    }
    this.#usedByOperation.set(operationId, used + 1);
    this.#used += 1;
    this.#totalUsed += 1;
    return this.#used;
  }

  /** Reserves one exploratory replay and its requests. Always leaves enough for one complete proof. */
  reserveReplay(requests: number): void {
    this.#requireGrant();
    const fits = requests <= this.#totalLeft - this.#proofReserve;
    if (this.#remainingReplays <= MIN_PROOF_REPLAYS || !fits) {
      throw new PolicyError(
        'LIMIT_REACHED',
        'No exploratory replays are left. The rest are kept for minimize_failure.',
      );
    }
    this.#remainingReplays -= 1;
    this.#totalUsed += requests;
  }

  /** Takes all remaining replays and requests, so nothing else can spend them during a proof. */
  takeBudgetForProof(steps: number): { maxReplays: number; maxRequests: number } {
    this.#requireGrant();
    const taken = { maxReplays: this.#remainingReplays, maxRequests: this.#totalLeft };
    if (taken.maxReplays < MIN_PROOF_REPLAYS || taken.maxRequests < steps * MIN_PROOF_REPLAYS) {
      throw new PolicyError('LIMIT_REACHED', 'Too little is left for a complete proof.');
    }
    this.#remainingReplays = 0;
    this.#totalUsed = this.#maxTotalRequests;
    return taken;
  }

  /** Gives back what a finished proof did not use. */
  returnBudget(unused: { replays: number; requests: number }): void {
    this.#remainingReplays += unused.replays;
    this.#totalUsed -= unused.requests;
  }
}
