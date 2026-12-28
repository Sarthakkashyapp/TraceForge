import type { MockUser, OperationId } from '../contracts/shop-api.js';

export type PolicyErrorCode = 'APPROVAL_REQUIRED' | 'LIMIT_REACHED';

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
 * Enforces approval and the request limit for one run.
 *
 * The backend owns this object. The agent only has the MCP client, so it cannot
 * approve its own actions or raise the limit. Nothing is approved at the start.
 */
export class PolicyGuard {
  readonly #maxRequests: number;
  #approval: Approval = { operationIds: [], actors: [] };
  #used = 0;

  constructor(maxRequests: number) {
    // NaN would make every comparison false and silently remove the limit.
    if (!Number.isInteger(maxRequests) || maxRequests < 0) {
      throw new RangeError('maxRequests must be a whole number of 0 or more.');
    }
    this.#maxRequests = maxRequests;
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

  /**
   * Checks one request and reserves its place in the budget before it is sent.
   * There is no `await` here, so parallel calls cannot share the last place.
   * Returns the request's number in this run.
   */
  reserve(operationId: OperationId, actor: MockUser): number {
    if (!this.#approval.operationIds.includes(operationId)) {
      throw new PolicyError('APPROVAL_REQUIRED', `Operation ${operationId} is not approved.`);
    }
    if (!this.#approval.actors.includes(actor)) {
      throw new PolicyError('APPROVAL_REQUIRED', `Actor ${actor} is not approved.`);
    }
    if (this.remainingRequests <= 0) {
      throw new PolicyError('LIMIT_REACHED', 'The request limit for this run was reached.');
    }
    this.#used += 1;
    return this.#used;
  }
}
