import type { MockUser, OperationId } from '../contracts/shop-api.js';
import { DEFAULT_MAX_REPLAYS, MIN_PROOF_REPLAYS } from '../engine/proof.js';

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

/** What the user agreed to. */
export interface Approval {
  operationIds: readonly OperationId[];
  actors: readonly MockUser[];
}

/**
 * Enforces approval, cancellation and the request and replay limits for one run.
 *
 * The backend owns this object. The agent only has the MCP client, so it cannot
 * approve its own actions or raise the limit. Nothing is approved at the start.
 */
export class PolicyGuard {
  readonly #maxRequests: number;
  readonly #cancelled: AbortSignal | undefined;
  #approval: Approval = { operationIds: [], actors: [] };
  #used = 0;
  #remainingReplays: number;

  constructor(maxRequests: number, maxReplays = DEFAULT_MAX_REPLAYS, cancelled?: AbortSignal) {
    // NaN would make every comparison false and silently remove the limit.
    for (const limit of [maxRequests, maxReplays]) {
      if (!Number.isInteger(limit) || limit < 0) {
        throw new RangeError('Limits must be whole numbers of 0 or more.');
      }
    }
    this.#maxRequests = maxRequests;
    this.#remainingReplays = maxReplays;
    this.#cancelled = cancelled;
  }

  /** Replaces the earlier approval. Requests already used still count. */
  approve(approval: Approval): void {
    // Copied, so later changes by the caller cannot widen the approval.
    this.#approval = {
      operationIds: [...approval.operationIds],
      actors: [...approval.actors],
    };
  }

  get remainingRequests(): number {
    return this.#maxRequests - this.#used;
  }

  get remainingReplays(): number {
    return this.#remainingReplays;
  }

  /** Every request, replay and proof passes this check first. */
  checkApproval(operationId: OperationId, actor: MockUser): void {
    if (this.#cancelled?.aborted) {
      throw new PolicyError('RUN_CANCELLED', 'This run was cancelled.');
    }
    if (!this.#approval.operationIds.includes(operationId)) {
      throw new PolicyError('APPROVAL_REQUIRED', `Operation ${operationId} is not approved.`);
    }
    if (!this.#approval.actors.includes(actor)) {
      throw new PolicyError('APPROVAL_REQUIRED', `Actor ${actor} is not approved.`);
    }
  }

  /**
   * Checks one request and reserves its place in the budget before it is sent.
   * There is no `await` here, so parallel calls cannot share the last place.
   * Returns the request's number in this run.
   */
  reserve(operationId: OperationId, actor: MockUser): number {
    this.checkApproval(operationId, actor);
    if (this.remainingRequests <= 0) {
      throw new PolicyError('LIMIT_REACHED', 'The request limit for this run was reached.');
    }
    this.#used += 1;
    return this.#used;
  }

  /** Reserves one exploratory replay. Always leaves enough for one complete proof. */
  reserveReplay(): void {
    if (this.#remainingReplays <= MIN_PROOF_REPLAYS) {
      throw new PolicyError(
        'LIMIT_REACHED',
        'No exploratory replays are left. The rest are kept for minimize_failure.',
      );
    }
    this.#remainingReplays -= 1;
  }

  /** Takes every remaining replay, so two proofs cannot spend the same budget. */
  takeReplaysForProof(): number {
    const taken = this.#remainingReplays;
    if (taken < MIN_PROOF_REPLAYS) {
      throw new PolicyError('LIMIT_REACHED', 'Too few replays are left for a complete proof.');
    }
    this.#remainingReplays = 0;
    return taken;
  }

  /** Gives back what a finished proof did not use. */
  returnReplays(unused: number): void {
    this.#remainingReplays += unused;
  }
}
