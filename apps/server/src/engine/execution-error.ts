export type ExecutionErrorCode =
  | 'INVALID_STEP'
  | 'UNKNOWN_BINDING'
  | 'INVALID_PATH_PARAMETER'
  | 'CAPTURE_FAILED'
  | 'REQUEST_FAILED'
  | 'REQUEST_TIMEOUT'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_RESPONSE';

/**
 * TraceForge could not run a step or trust its result.
 * A normal API rejection such as 409 is an observation, not an ExecutionError.
 */
export class ExecutionError extends Error {
  readonly code: ExecutionErrorCode;

  constructor(code: ExecutionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExecutionError';
    this.code = code;
  }
}
