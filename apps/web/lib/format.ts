import type { Outcome, RunStatus } from './run-types';

export const rupees = (amount: number | null) => (amount === null ? 'unknown' : `₹${amount.toLocaleString('en-IN')}`);

export const duration = (ms: number | null) => {
  if (ms === null) return 'none';
  return ms < 1_000 ? `${ms} ms` : `${(ms / 1_000).toFixed(1)} s`;
};

export const clockTime = (iso: string) => new Date(iso).toLocaleTimeString('en-GB');

export const STATUS_TEXT: Record<RunStatus, string> = {
  planning: 'Gemini is writing a plan',
  waiting_for_approval: 'Waiting for your decision',
  running: 'Testing the shop',
  completed: 'Finished',
  cancelled: 'Stopped by you',
  failed: 'Ended by an error',
};

export const OUTCOME_TEXT: Record<Outcome, string> = {
  bug_verified: 'Bug found and verified',
  violation_not_verified: 'Rule broken, but not independently verified',
  no_violation_found: 'No bug found',
  inconclusive: 'No conclusion',
};

const STOP_REASONS: Record<string, string> = {
  plan_invalid: 'Gemini did not propose a valid plan.',
  plan_rejected: 'You rejected the plan.',
  approval_expired: 'The plan was not approved in time.',
  not_approved: 'The run had no approval.',
  cancelled: 'You stopped the investigation.',
  proof_verified: 'The bug is proved, so testing stopped.',
  model_finished: 'Gemini finished testing its ideas.',
  decision_limit: 'The limit of Gemini decisions was reached.',
  token_limit: 'The token limit was reached.',
  tool_call_limit: 'The limit of tool calls was reached.',
  time_limit: 'The time limit was reached.',
  model_error: 'Gemini stopped answering.',
  tool_error: 'The test shop or its tools failed.',
};
const ERRORS: Record<string, string> = {
  GEMINI_TIMEOUT: 'Gemini did not answer in time.',
  GEMINI_UNREACHABLE: 'Gemini could not be reached.',
  GEMINI_RATE_LIMITED: 'The Gemini rate limit was reached. Try again in a minute.',
  GEMINI_QUOTA_EXHAUSTED: 'The daily Gemini quota is used up. Try again tomorrow.',
  GEMINI_UNAVAILABLE: 'Gemini is temporarily unavailable. Try again later.',
  GEMINI_REJECTED: 'Gemini refused the request.',
  GEMINI_BAD_RESPONSE: 'Gemini sent an answer that could not be used.',
  SANDBOX_FAILED: 'The test shop could not start.',
  STORAGE_FAILED: 'The history could not be saved, so the run was stopped.',
  RUN_INTERRUPTED: 'The backend restarted, so this investigation could not go on. Start a new one.',
  INTERNAL_ERROR: 'The backend had an unexpected error.',
};

/** A code we do not know is shown as it is, never hidden. */
export const stopText = (reason: string) => STOP_REASONS[reason] ?? reason;
export const errorText = (code: string) => ERRORS[code] ?? code;
