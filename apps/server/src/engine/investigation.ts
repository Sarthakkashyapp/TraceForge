import { operations } from '../contracts/shop-api.js';
import type { Bindings } from './bindings.js';
import { ExecutionError, NOT_SENT, type ExecutionErrorCode } from './execution-error.js';
import { executeStep, type ExecutionRecord } from './executor.js';
import { checkInvariant, type InvariantResult, type InvariantRule } from './invariants.js';
import type { ProofResult } from './proof.js';
import type { ReplayPlan } from './replay-steps.js';
import type { ReplayRecord } from './replay.js';
import { createTrackedState, trackExecution, type TrackedState } from './state-tracker.js';
import { DEFAULT_LIMITS, type ExecutionLimits, type WorkflowStep } from './workflow.js';

/** One request the agent tried, and what the rules said straight after it. */
export interface Attempt {
  number: number;
  /** With placeholders, not real IDs, so the step can be replayed in a new sandbox. */
  step: WorkflowStep;
  /** Null when no usable response was received. */
  record: ExecutionRecord | null;
  error: { code: ExecutionErrorCode; message: string } | null;
  checks: InvariantResult[];
}

/** Everything recorded about one run, as plain data. */
export interface RunEvidence {
  attempts: readonly Attempt[];
  /** Full evidence of replays and proofs. Each plan maps back to this run's step numbers. */
  replays: readonly { plan: ReplayPlan; replay: ReplayRecord }[];
  proofs: readonly { plan: ReplayPlan; proof: ProofResult }[];
}

/** True when the request may have changed the API, but we cannot tell. */
export function outcomeIsUncertain({ step, record, error }: Omit<Attempt, 'checks'>): boolean {
  if (!operations[step.operationId].changesState) return false;
  if (record) return record.response.status >= 500;
  return error !== null && !NOT_SENT.has(error.code);
}

/**
 * The evidence of one run against one sandbox, built one request at a time.
 *
 * runWorkflow runs a list of steps that is known in advance. Here the next step is
 * chosen after seeing the last response, and a failed step does not end the run.
 */
export class Investigation implements RunEvidence {
  readonly state: TrackedState = createTrackedState();
  /** Full evidence of replays and proofs. Each plan maps back to this run's step numbers. */
  readonly replays: { plan: ReplayPlan; replay: ReplayRecord }[] = [];
  readonly proofs: { plan: ReplayPlan; proof: ProofResult }[] = [];
  readonly rules: readonly InvariantRule[];
  readonly limits: ExecutionLimits;
  readonly #attempts: Attempt[] = [];
  readonly #bindings: Bindings = new Map();
  readonly #baseUrl: string | null;
  /** The first state-changing request whose result we do not know. */
  #uncertainAttempt: number | null = null;
  #lastRun: Promise<unknown> = Promise.resolve();

  constructor(options: {
    /** Null when the run ended before it had a shop. Such a run can send nothing. */
    baseUrl: string | null;
    rules: readonly InvariantRule[];
    /** The policy guard limits the number of requests, not this class. */
    limits?: Partial<Omit<ExecutionLimits, 'maxRequests'>>;
  }) {
    this.#baseUrl = options.baseUrl;
    this.rules = structuredClone(options.rules);
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
  }

  get attempts(): readonly Attempt[] {
    return this.#attempts;
  }

  /**
   * Sends one request, records it and checks every rule.
   * Requests run one after another, so the history is an order that can be replayed.
   */
  run(number: number, step: WorkflowStep): Promise<Attempt> {
    const result = this.#lastRun.then(() => this.#runNow(number, step));
    // An unexpected error goes to the caller; it must not block later requests.
    this.#lastRun = result.catch(() => {});
    return result;
  }

  /**
   * The current result of every rule. A rule cannot pass while a request has an unknown
   * outcome, because a refund that timed out may still have been paid. A violation stays:
   * a missing response cannot undo refunds that were already observed.
   */
  checkRules(): InvariantResult[] {
    return this.rules.map((rule) => {
      const result = checkInvariant(rule, this.state);
      if (result.status !== 'passed' || this.#uncertainAttempt === null) return result;
      return {
        ruleId: rule.id,
        status: 'unknown',
        reason: `Step ${this.#uncertainAttempt} may have changed data, but its result is unknown.`,
      };
    });
  }

  async #runNow(number: number, step: WorkflowStep): Promise<Attempt> {
    if (this.#baseUrl === null) throw new Error('This run has no shop.');
    let record: ExecutionRecord | null = null;
    let error: Attempt['error'] = null;
    try {
      record = await executeStep({
        baseUrl: this.#baseUrl,
        stepNumber: number,
        step,
        bindings: this.#bindings,
        limits: this.limits,
      });
    } catch (cause) {
      if (!(cause instanceof ExecutionError)) throw cause;
      error = { code: cause.code, message: cause.message };
      record = cause.record ?? null;
    }

    if (record) trackExecution(this.state, record);
    const attempt = { number, step, record, error };
    if (outcomeIsUncertain(attempt)) this.#uncertainAttempt ??= number;
    const checked: Attempt = { ...attempt, checks: this.checkRules() };
    this.#attempts.push(checked);
    return checked;
  }
}
