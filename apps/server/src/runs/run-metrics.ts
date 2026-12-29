import type { StoredEvent } from '../store/run-store.js';

interface Timing {
  count: number;
  averageMs: number | null;
  maxMs: number | null;
}

/** What a run cost and where its time went. Built from saved events, so it is never lost. */
export interface RunMetrics {
  /** Every request sent to Gemini, failed ones included, without our own waits. */
  model: Timing & { tokens: number; failures: number; retries: number; retryWaitMs: number };
  tools: Timing & { failures: number };
  /** How often each error code happened. */
  errors: Record<string, number>;
}

function timing(durations: number[]): Timing {
  const total = durations.reduce((sum, value) => sum + value, 0);
  return {
    count: durations.length,
    averageMs: durations.length > 0 ? Math.round(total / durations.length) : null,
    maxMs: durations.length > 0 ? Math.max(...durations) : null,
  };
}

export function summarizeEvents(events: readonly StoredEvent[]): RunMetrics {
  const model: number[] = [];
  const tools: number[] = [];
  const errors: Record<string, number> = {};
  const totals = { tokens: 0, modelFailures: 0, retries: 0, retryWaitMs: 0, toolFailures: 0 };
  const countError = (code: string) => (errors[code] = (errors[code] ?? 0) + 1);

  for (const { event } of events) {
    if (event.type === 'decision') {
      model.push(event.latencyMs);
      totals.tokens += event.tokens;
    } else if (event.type === 'retry' || event.type === 'model_failed') {
      // Null means the request was never sent, for example after a cancellation.
      if (event.latencyMs !== null) model.push(event.latencyMs);
      totals.modelFailures += 1;
      countError(event.errorCode);
      if (event.type === 'retry') {
        totals.retries += 1;
        totals.retryWaitMs += event.waitMs;
      }
    } else if (event.type === 'tool') {
      tools.push(event.durationMs);
      if (!event.ok) {
        totals.toolFailures += 1;
        countError(event.result);
      }
    }
  }
  const { tokens, modelFailures, retries, retryWaitMs, toolFailures } = totals;
  return {
    model: { ...timing(model), tokens, failures: modelFailures, retries, retryWaitMs },
    tools: { ...timing(tools), failures: toolFailures },
    errors,
  };
}
