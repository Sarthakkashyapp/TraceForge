import { API_URL } from './api';
import type { Approval, Run } from './run-types';

/** A refusal by the backend, with its own readable message. Other errors are network problems. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const describeError = (error: unknown): string =>
  error instanceof ApiError ? error.message : 'The backend could not be reached. Check your connection and try again.';

const REQUEST_TIMEOUT_MS = 20_000;

async function call<Result>(path: string, body?: object): Promise<Result> {
  const response = await fetch(`${API_URL}/api/runs${path}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const answer = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(response.status, answer?.error?.message ?? `The backend answered with status ${response.status}.`);
  }
  return answer as Result;
}

export const startRun = async (duplicateRefund: boolean): Promise<string> =>
  (await call<{ id: string }>('', { duplicateRefund })).id;

export const fetchRun = (id: string) => call<Run>(`/${encodeURIComponent(id)}`);

export const decidePlan = (id: string, { approvalId, fingerprint }: Approval, decision: 'approve' | 'reject') =>
  call(`/${encodeURIComponent(id)}/approval`, { approvalId, fingerprint, decision });

export const cancelRun = (id: string) => call(`/${encodeURIComponent(id)}/cancel`, {});

export const eventsUrl = (id: string) => `${API_URL}/api/runs/${encodeURIComponent(id)}/events`;
