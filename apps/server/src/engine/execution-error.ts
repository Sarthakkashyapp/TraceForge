import type { ExecutionRecord } from './executor.js';

export type ExecutionErrorCode =
  | 'INVALID_STEP'
  | 'UNKNOWN_BINDING'
  | 'INVALID_PATH_PARAMETER'
  | 'CAPTURE_FAILED'
  | 'REQUEST_FAILED'
  | 'REQUEST_TIMEOUT'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_RESPONSE';

/** These errors happen before anything is sent, so the API cannot have changed. */
export const NOT_SENT: ReadonlySet<ExecutionErrorCode> = new Set([
  'INVALID_STEP',
  'UNKNOWN_BINDING',
  'INVALID_PATH_PARAMETER',
]);

/**
 * TraceForge could not run a step or trust its result.
 * A normal API rejection such as 409 is an observation, not an ExecutionError.
 */
export class ExecutionError extends Error {
  readonly code: ExecutionErrorCode;
  /** Set when a valid response arrived before the step failed. It is still evidence. */
  readonly record?: ExecutionRecord;

  constructor(code: ExecutionErrorCode, message: string, options?: ErrorOptions & { record?: ExecutionRecord }) {
    super(message, options);
    this.name = 'ExecutionError';
    this.code = code;
    this.record = options?.record;
  }
}
