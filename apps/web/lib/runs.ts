import { getToken } from '@clerk/nextjs';
import { API_URL } from './api';
import { readEventStream } from './read-events';
import type { Approval, Run, TimelineEntry } from './run-types';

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

/**
 * Sends a request as the signed-in user. A token lives for one minute and Clerk renews it, so
 * it is asked for every time. A refused token is renewed once; nothing happened on the backend
 * until then, so sending the same request again is safe.
 */
async function send(path: string, init: RequestInit): Promise<Response> {
  for (const skipCache of [false, true]) {
    const token = await getToken({ skipCache });
    if (!token) break;
    const response = await fetch(`${API_URL}/api/runs${path}`, {
      ...init,
      cache: 'no-store',
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
    });
    if (response.ok) return response;
    if (response.status === 401 && !skipCache) continue;
    const answer = await response.json().catch(() => null);
    const message = answer?.error?.message ?? `The backend answered with status ${response.status}.`;
    throw new ApiError(response.status, message);
  }
  throw new ApiError(401, 'Sign in to continue.');
}

async function call<Result>(path: string, body?: object): Promise<Result> {
  const response = await send(path, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  return (await response.json()) as Result;
}

export const startRun = async (duplicateRefund: boolean): Promise<string> =>
  (await call<{ id: string }>('', { duplicateRefund })).id;

export const fetchRun = (id: string) => call<Run>(`/${encodeURIComponent(id)}`);

export const decidePlan = (id: string, { approvalId, fingerprint }: Approval, decision: 'approve' | 'reject') =>
  call(`/${encodeURIComponent(id)}/approval`, { approvalId, fingerprint, decision });

export const cancelRun = (id: string) => call(`/${encodeURIComponent(id)}/cancel`, {});

/**
 * Reads the events after the given one, live, until the stream ends. Returns true if the
 * backend has nothing more to send for this run, ever.
 */
export async function followEvents(
  id: string,
  after: number,
  { signal, onOpen, onEntry }: { signal: AbortSignal; onOpen: () => void; onEntry: (entry: TimelineEntry) => void },
): Promise<boolean> {
  const response = await send(`/${encodeURIComponent(id)}/events`, {
    signal,
    headers: { 'Last-Event-ID': String(after) },
  });
  if (response.status === 204) return true;
  if (!response.body) throw new Error('The stream has no content.');
  onOpen();
  await readEventStream(response.body, (data) => onEntry(JSON.parse(data) as TimelineEntry));
  return false;
}
