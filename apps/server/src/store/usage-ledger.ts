const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

export interface StartRequest {
  ownerId: string;
  /** Every limit counts starts in a sliding window: exactly the last 60 minutes or 24 hours. */
  maxPerUserPerHour: number;
  maxPerHour: number;
  maxPerDay: number;
  /** What this run and all active ones may still need, compared with what is left today. */
  geminiRequestsNeeded: number;
  maxGeminiRequestsPerDay: number;
}

export interface StartRefusal {
  code: 'USER_HOURLY_LIMIT' | 'TOO_MANY_STARTS' | 'DAILY_LIMIT_REACHED';
  /** When a place becomes free. Null if that is not known. */
  retryAfterMs: number | null;
}

export interface GeminiReservation {
  /** The run that sends the request. Its requests are counted for as long as they are kept. */
  caller: string;
  maxPerCaller: number;
  maxPerDay: number;
}

/**
 * Counts what must stay limited across restarts. Both methods check and count in one step, so
 * parallel calls cannot take the same last place. If counting fails, they reject, and the
 * caller must then not go on.
 */
export interface UsageLedger {
  /** Counts one start and returns null, or counts nothing and says why. */
  reserveStart(request: StartRequest): Promise<StartRefusal | null>;
  /** Counts one request to Gemini and returns true, or counts nothing and returns false. */
  reserveGeminiRequest(reservation: GeminiReservation): Promise<boolean>;
}

export interface CountedStart {
  ownerId: string;
  at: number;
}

/** The decision itself, the same for memory and database. Starts are given oldest first. */
export function refuseStart(
  request: StartRequest,
  startsToday: readonly CountedStart[],
  geminiRequestsToday: number,
  now: number,
): StartRefusal | null {
  const check = (code: StartRefusal['code'], starts: readonly CountedStart[], max: number, windowMs: number) => {
    const counted = starts.filter(({ at }) => now - at < windowMs);
    if (counted.length < max) return null;
    return { code, retryAfterMs: counted[counted.length - max]!.at + windowMs - now };
  };
  const own = startsToday.filter(({ ownerId }) => ownerId === request.ownerId);
  const geminiLeft = request.maxGeminiRequestsPerDay - geminiRequestsToday;
  // The user's own limit comes first, because that message helps the most.
  return (
    check('USER_HOURLY_LIMIT', own, request.maxPerUserPerHour, HOUR_MS) ??
    check('DAILY_LIMIT_REACHED', startsToday, request.maxPerDay, DAY_MS) ??
    check('TOO_MANY_STARTS', startsToday, request.maxPerHour, HOUR_MS) ??
    (geminiLeft < request.geminiRequestsNeeded ? { code: 'DAILY_LIMIT_REACHED', retryAfterMs: null } : null)
  );
}

/** For tests and for running without a database. Nothing here waits, so each call is one step. */
export class InMemoryUsageLedger implements UsageLedger {
  #starts: CountedStart[] = [];
  #requests: { caller: string; at: number }[] = [];

  async reserveStart(request: StartRequest): Promise<StartRefusal | null> {
    const now = Date.now();
    this.#starts = this.#starts.filter(({ at }) => now - at < DAY_MS);
    const refusal = refuseStart(request, this.#starts, this.#requestsToday(now), now);
    if (!refusal) this.#starts.push({ ownerId: request.ownerId, at: now });
    return refusal;
  }

  async reserveGeminiRequest({ caller, maxPerCaller, maxPerDay }: GeminiReservation): Promise<boolean> {
    const now = Date.now();
    if (this.#requestsToday(now) >= maxPerDay) return false;
    if (this.#requests.filter((request) => request.caller === caller).length >= maxPerCaller) return false;
    this.#requests.push({ caller, at: now });
    return true;
  }

  #requestsToday(now: number): number {
    // Older ones can go: no run lives that long.
    this.#requests = this.#requests.filter(({ at }) => now - at < DAY_MS);
    return this.#requests.length;
  }
}
