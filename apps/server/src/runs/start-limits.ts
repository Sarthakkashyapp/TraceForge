import { DEFAULT_AGENT_LIMITS } from '../agent/agent.js';
import { GeminiError } from '../llm/gemini.js';
import { geminiPacer, RequestPacer } from '../llm/request-pacer.js';
import type { StartRefusal, UsageLedger } from '../store/usage-ledger.js';

const HOUR_MS = 3_600_000;

/** Every decision needs one request, and a run may repeat three failed ones. */
export const MAX_GEMINI_REQUESTS_PER_RUN = DEFAULT_AGENT_LIMITS.maxDecisions + 3;

/** Each run costs Gemini requests from one small quota that all users share. */
export const DEFAULT_START_LIMITS = {
  maxActiveRuns: 3,
  maxActivePerUser: 2,
  maxStartsPerHourPerUser: 6,
  /** A visitor is a network address. This slows down one person with many accounts. */
  maxActivePerVisitor: 2,
  maxStartsPerHourPerVisitor: 6,
  maxStartsPerHour: 20,
  maxStartsPerDay: 30,
  /** A careful guess, because the daily quota of our Gemini project is not known. */
  maxGeminiRequestsPerDay: 400,
};
export type StartLimitOptions = typeof DEFAULT_START_LIMITS;

export type RunLimitCode =
  | StartRefusal['code']
  | 'TOO_MANY_ACTIVE_RUNS'
  | 'USER_ACTIVE_LIMIT'
  | 'VISITOR_ACTIVE_LIMIT'
  | 'VISITOR_HOURLY_LIMIT';

export class RunLimitError extends Error {
  constructor(
    readonly code: RunLimitCode,
    /** When a place becomes free. Null if that depends on when a run ends. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(code);
    this.name = 'RunLimitError';
  }
}

export interface Starter {
  ownerId: string;
  /** From the network address. Kept only in memory, and never saved or logged. */
  visitor: string;
}

/**
 * Decides whether one more run may start. Active runs live in this process and end with it, so
 * they are counted here. The ledger counts everything that must survive a restart.
 */
export class StartLimits {
  readonly #limits: StartLimitOptions;
  readonly #ledger: UsageLedger;
  /** Every run that is starting or active. */
  readonly #active = new Set<Starter>();
  /** Oldest first, only the last hour. */
  #visitorStarts: { at: number; visitor: string }[] = [];

  constructor(ledger: UsageLedger, limits: Partial<StartLimitOptions> = {}) {
    this.#ledger = ledger;
    this.#limits = { ...DEFAULT_START_LIMITS, ...limits };
  }

  /** Takes a place or throws a RunLimitError. Returns "free the place", for when the run ends. */
  async take({ ownerId, visitor }: Starter): Promise<() => void> {
    const limits = this.#limits;
    const now = Date.now();
    // Up to the first `await`, nothing else can run, so parallel starts cannot share a place.
    const active = [...this.#active];
    if (active.filter((run) => run.ownerId === ownerId).length >= limits.maxActivePerUser) {
      throw new RunLimitError('USER_ACTIVE_LIMIT');
    }
    if (active.filter((run) => run.visitor === visitor).length >= limits.maxActivePerVisitor) {
      throw new RunLimitError('VISITOR_ACTIVE_LIMIT');
    }
    if (active.length >= limits.maxActiveRuns) throw new RunLimitError('TOO_MANY_ACTIVE_RUNS');

    this.#visitorStarts = this.#visitorStarts.filter(({ at }) => now - at < HOUR_MS);
    const starts = this.#visitorStarts.filter((start) => start.visitor === visitor);
    if (starts.length >= limits.maxStartsPerHourPerVisitor) {
      const next = starts[starts.length - limits.maxStartsPerHourPerVisitor]!;
      throw new RunLimitError('VISITOR_HOURLY_LIMIT', next.at + HOUR_MS - now);
    }

    const place = { ownerId, visitor };
    const start = { at: now, visitor };
    this.#active.add(place);
    this.#visitorStarts.push(start);
    const giveBack = () => {
      this.#active.delete(place);
      this.#visitorStarts = this.#visitorStarts.filter((other) => other !== start);
    };

    let refusal: StartRefusal | null;
    try {
      refusal = await this.#ledger.reserveStart({
        ownerId,
        maxPerUserPerHour: limits.maxStartsPerHourPerUser,
        maxPerHour: limits.maxStartsPerHour,
        maxPerDay: limits.maxStartsPerDay,
        // Enough for this run and all active ones at their longest, so none must stop halfway.
        geminiRequestsNeeded: this.#active.size * MAX_GEMINI_REQUESTS_PER_RUN,
        maxGeminiRequestsPerDay: limits.maxGeminiRequestsPerDay,
      });
    } catch (error) {
      giveBack();
      throw error;
    }
    if (refusal) {
      giveBack();
      throw new RunLimitError(refusal.code, refusal.retryAfterMs);
    }
    return () => void this.#active.delete(place);
  }
}

export interface BudgetOptions {
  ledger: UsageLedger;
  /** The run ID, or the name of another part that asks Gemini. */
  caller: string;
  maxRequests?: number;
  maxPerDay?: number;
  shared?: RequestPacer;
}

/**
 * The shared pacer with a hard stop. The Gemini client asks its pacer before every single
 * request, including retries, so no request can skip the budget. It does not trust the agent's
 * own limits.
 */
export class BudgetedPacer extends RequestPacer {
  readonly #options: Required<BudgetOptions>;

  constructor({
    ledger,
    caller,
    maxRequests = MAX_GEMINI_REQUESTS_PER_RUN,
    maxPerDay = DEFAULT_START_LIMITS.maxGeminiRequestsPerDay,
    shared = geminiPacer,
  }: BudgetOptions) {
    super(shared.minIntervalMs);
    this.#options = { ledger, caller, maxRequests, maxPerDay, shared };
  }

  /**
   * Reserves first and waits then. The other way round, a slow database would shorten the time
   * between two requests. A wait that is cancelled has used up its reservation, which is safe.
   */
  override async waitForTurn(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const { ledger, caller, maxRequests: maxPerCaller, maxPerDay, shared } = this.#options;
    const reserved = await ledger
      .reserveGeminiRequest({ caller, maxPerCaller, maxPerDay })
      .catch((error: unknown) => {
        // Without a reservation nothing is sent. The run reports only that Gemini was not reached.
        console.error('Reserving a Gemini request failed:', error);
        throw error;
      });
    // Never retried, and the run then ends normally with the evidence it has.
    if (!reserved) throw new GeminiError('GEMINI_QUOTA_EXHAUSTED');
    await shared.waitForTurn(signal);
  }
}
