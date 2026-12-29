/**
 * The parts of the backend's answers that this page uses. A backend test checks that the real
 * answers fit these types, so the two cannot drift apart unnoticed.
 */
export type RunStatus =
  | 'planning'
  | 'waiting_for_approval'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'failed';
export type Outcome = 'bug_verified' | 'violation_not_verified' | 'no_violation_found' | 'inconclusive';
export type ReplayOutcome = 'reproduced' | 'not_reproduced' | 'inconclusive';

export interface Approval {
  approvalId: string;
  fingerprint: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  expiresAt: string;
  decidedAt: string | null;
  /** Written by Gemini. */
  plan: { objective: string; steps: { operationId: string; actor: string; purpose: string }[] };
  /** Written by the backend. */
  scope: {
    rules: { id: string; description: string }[];
    actors: string[];
    operations: {
      operationId: string;
      method: string;
      path: string;
      changesState: boolean;
      maxRequests: number;
    }[];
  };
}

export interface Exchange {
  actor: string;
  request: { method: string; path: string; body?: unknown };
  response: { status: number; body: unknown };
}

export type RunEvent =
  | { type: 'approval_requested' }
  | { type: 'approval_decided'; status: Approval['status'] }
  | { type: 'plan_invalid'; attempt: number; problems: string[] }
  | { type: 'decision'; number: number; tokens: number; toolCalls: number; latencyMs: number }
  | { type: 'retry'; errorCode: string; waitMs: number }
  | { type: 'model_failed'; errorCode: string }
  | {
      type: 'tool';
      name: string;
      result: string;
      ok: boolean;
      durationMs: number;
      operationId?: string;
      invalidFields?: string[];
      exchange?: Exchange;
    }
  | { type: 'fallback_proof'; ruleId: string }
  | { type: 'stopped'; reason: string; errorCode: string | null }
  | { type: 'run_finished'; status: RunStatus; outcome: Outcome | null };

export interface TimelineEntry {
  number: number;
  at: string;
  event: RunEvent;
}

export interface Proof {
  status: 'verified' | 'unstable' | 'not_reproduced' | 'inconclusive';
  minimization: 'one_minimal' | 'incomplete' | null;
  incompleteReason: string | null;
  removals: { step: number; operationId: string; outcome: ReplayOutcome }[];
  steps: { step: number; operationId: string; actor: string; method: string; path: string; body: unknown }[];
  verification: {
    reproduced: number;
    required: number;
    separateCopies: number;
    replays: {
      number: number;
      outcome: ReplayOutcome;
      violations: { limit: number; actual: number }[];
      responses: { operationId: string; status: number }[];
    }[];
  };
}

export type Finding =
  | { level: 'verified' | 'observed'; ruleId: string; text: string; proof: Proof | null }
  | { level: 'suspected'; step: number; operationId: string; text: string };

export interface Report {
  outcome: Outcome;
  summary: string;
  stopReason: string;
  rules: { ruleId: string; description: string; status: string; reason: string | null }[];
  findings: Finding[];
  refunds: {
    step: number;
    requestedAmount: number | null;
    remainingBefore: number | null;
    outcome: 'accepted' | 'refused' | 'unknown' | 'not_sent';
    excess: 'none' | 'single' | 'combined' | null;
    response: { status: number; errorCode: string | null } | null;
  }[];
  limitations: string[];
  usage: { decisions: number; toolCalls: number; totalTokens: number; durationMs: number };
}

interface Timing {
  count: number;
  averageMs: number | null;
  maxMs: number | null;
}

export interface Metrics {
  model: Timing & { tokens: number; failures: number; retries: number; retryWaitMs: number };
  tools: Timing & { failures: number };
  errors: Record<string, number>;
}

export interface Run {
  id: string;
  bugs: { duplicateRefund: boolean };
  createdAt: string;
  status: RunStatus;
  errorCode: string | null;
  approval: Approval | null;
  report: Report | null;
  limitTexts: string[];
  metrics: Metrics;
}

export const isFinished = (status: RunStatus) =>
  status === 'completed' || status === 'cancelled' || status === 'failed';
