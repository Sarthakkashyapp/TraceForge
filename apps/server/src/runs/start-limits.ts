import { DEFAULT_AGENT_LIMITS } from '../agent/agent.js';
import { GeminiError } from '../llm/gemini.js';
import { geminiPacer, RequestPacer } from '../llm/request-pacer.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Each run costs Gemini requests from one small quota that all visitors share. */
export const DEFAULT_START_LIMITS = {
  maxActiveRuns: 3,
  maxActivePerVisitor: 2,
  maxStartsPerHour: 20,
  maxStartsPerHourPerVisitor: 6,
  maxStartsPerDay: 30,
};
export type StartLimitOptions = typeof DEFAULT_START_LIMITS;

export type RunLimitCode =
  | 'TOO_MANY_ACTIVE_RUNS'
  | 'TOO_MANY_STARTS'
  | 'DAILY_LIMIT_REACHED'
  | 'VISITOR_ACTIVE_LIMIT'
  | 'VISITOR_HOURLY_LIMIT';

/** Every decision needs one request, and a run may repeat three failed ones. */
export const MAX_GEMINI_REQUESTS_PER_RUN = DEFAULT_AGENT_LIMITS.maxDecisions + 3;
/** A careful guess, because the daily quota of our Gemini project is not known. */
export const DEFAULT_MAX_GEMINI_REQUESTS_PER_DAY = 400;

/**
 * Counts what costs quota: requests that are really sent to Gemini, including retries and
 * failures. It does not trust the agent's own limits. In any 24 hours at most `maxPerDay`
 * requests are sent.
 */
export class GeminiBudget {
  readonly #maxPerDay: number;
  readonly #pacer: RequestPacer;
  #sentAt: number[] = [];

  constructor(maxPerDay = DEFAULT_MAX_GEMINI_REQUESTS_PER_DAY, pacer = geminiPacer) {
    this.#maxPerDay = maxPerDay;
    this.#pacer = pacer;
  }

  left(): number {
    const now = Date.now();
    this.#sentAt = this.#sentAt.filter((at) => now - at < DAY_MS);
    return this.#maxPerDay - this.#sentAt.length;
  }

  /**
   * The shared pacer with a hard stop. The Gemini client asks it before every single request,
   * so no request can skip it. Create a new one for each run.
   */
  createPacer(maxRequests = MAX_GEMINI_REQUESTS_PER_RUN): RequestPacer {
    const spend = () => {
      if (maxRequests <= 0 || this.left() <= 0) {
        // Never retried, and the run then ends normally with the evidence it has.
        throw new GeminiError('GEMINI_QUOTA_EXHAUSTED');
      }
      maxRequests -= 1;
      this.#sentAt.push(Date.now());
    };
    return new BudgetedPacer(this.#pacer, spend);
  }
}

class BudgetedPacer extends RequestPacer {
  readonly #shared: RequestPacer;
  readonly #spend: () => void;

  constructor(shared: RequestPacer, spend: () => void) {
    super(shared.minIntervalMs);
    this.#shared = shared;
    this.#spend = spend;
  }

  /** Spends after the wait, right before the request, so a cancelled wait costs nothing. */
  override async waitForTurn(signal: AbortSignal): Promise<void> {
    await this.#shared.waitForTurn(signal);
    this.#spend();
  }
}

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

/**
 * Decides whether one more run may start. Nothing here waits, so parallel requests are counted
 * one after the other and cannot share the last place. The windows slide: a start stops
 * counting exactly one hour or one day later, so there is no reset moment to wait for.
 */
export class StartLimits {
  readonly #limits: StartLimitOptions;
  /** The visitor of every run that is starting or active. */
  readonly #active: string[] = [];
  /** Oldest first. Never longer than the daily limit. */
  #starts: { at: number; visitor: string }[] = [];

  readonly #budget: GeminiBudget | undefined;

  constructor(limits: Partial<StartLimitOptions> = {}, budget?: GeminiBudget) {
    this.#limits = { ...DEFAULT_START_LIMITS, ...limits };
    this.#budget = budget;
  }

  /** Takes a place or throws a RunLimitError. Returns "free the place", for when the run ends. */
  take(visitor: string): () => void {
    const limits = this.#limits;
    const now = Date.now();
    this.#starts = this.#starts.filter(({ at }) => now - at < DAY_MS);
    const mine = ({ visitor: other }: { visitor: string }) => other === visitor;

    const check = (code: RunLimitCode, starts: { at: number }[], max: number, windowMs: number) => {
      const counted = starts.filter(({ at }) => now - at < windowMs);
      if (counted.length < max) return;
      throw new RunLimitError(code, counted[counted.length - max]!.at + windowMs - now);
    };
    // The visitor's own limits come first, because those messages help the most.
    if (this.#active.filter((other) => other === visitor).length >= limits.maxActivePerVisitor) {
      throw new RunLimitError('VISITOR_ACTIVE_LIMIT');
    }
    check('VISITOR_HOURLY_LIMIT', this.#starts.filter(mine), limits.maxStartsPerHourPerVisitor, HOUR_MS);
    check('DAILY_LIMIT_REACHED', this.#starts, limits.maxStartsPerDay, DAY_MS);
    check('TOO_MANY_STARTS', this.#starts, limits.maxStartsPerHour, HOUR_MS);
    if (this.#active.length >= limits.maxActiveRuns) throw new RunLimitError('TOO_MANY_ACTIVE_RUNS');
    // Enough for this run and all active ones at their longest, so none must stop halfway.
    const reserved = (this.#active.length + 1) * MAX_GEMINI_REQUESTS_PER_RUN;
    if (this.#budget && this.#budget.left() < reserved) throw new RunLimitError('DAILY_LIMIT_REACHED');

    this.#starts.push({ at: now, visitor });
    this.#active.push(visitor);
    let taken = true;
    return () => {
      if (taken) this.#active.splice(this.#active.indexOf(visitor), 1);
      taken = false;
    };
  }
}
