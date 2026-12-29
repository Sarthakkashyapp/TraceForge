import type { AgentEvent } from '../agent/agent.js';
import type { RunEvidence } from '../engine/investigation.js';
import type { ApprovalRecord } from '../policy/approval-gate.js';
import type { RunReport } from '../report/run-report.js';
import type { SeededBugs } from '../mock-api/shop-state.js';

export type ActiveStatus = 'planning' | 'waiting_for_approval' | 'running';
/** completed: the run ended by itself or by a limit. Its report says what that means. */
export type FinalStatus = 'completed' | 'cancelled' | 'failed';
export type RunStatus = ActiveStatus | FinalStatus;

export type RunEvent =
  | AgentEvent
  /** Always the last event, so a reader knows that nothing follows. */
  | { type: 'run_finished'; status: FinalStatus; outcome: RunReport['outcome'] | null };

/** The writer numbers the events, from 1, so a repeated write can be recognized. */
export interface StoredEvent {
  number: number;
  at: string;
  event: RunEvent;
}

export interface NewRun {
  id: string;
  /** The Clerk user who started the run, from the checked token. Never changes, never shown. */
  ownerId: string;
  /** Chosen by the user. For the backend and the user only; the agent must never see it. */
  bugs: SeededBugs;
  createdAt: string;
}

export interface StoredRun extends NewRun {
  status: RunStatus;
  finishedAt: string | null;
  errorCode: string | null;
  /** The plan, its scope and the user's decision. Null until a valid plan exists. */
  approval: ApprovalRecord | null;
  /** Null until the run ends, and after an internal error. */
  report: RunReport | null;
}

export interface RunSummary extends Pick<StoredRun, 'id' | 'bugs' | 'createdAt' | 'status' | 'finishedAt'> {
  outcome: RunReport['outcome'] | null;
}

export interface FinishedRun {
  status: FinalStatus;
  errorCode: string | null;
  report: RunReport | null;
  evidence: RunEvidence | null;
  /** The run_finished event. */
  lastEvent: StoredEvent;
}

/**
 * Keeps the history of runs. Everything in it is plain JSON, so memory and a database
 * behave the same. It only remembers: the approval gate decides whether a run may act.
 *
 * Every method is one unit: all of it is saved, or it rejects and nothing is.
 * A decided approval and a finished run can never be changed.
 */
export interface RunStore {
  createRun(run: NewRun): Promise<void>;
  /** Saves one event together with the change it reports, so the two cannot disagree. */
  addEvent(
    runId: string,
    event: StoredEvent,
    changes?: { status?: ActiveStatus; approval?: ApprovalRecord },
  ): Promise<void>;
  finishRun(runId: string, result: FinishedRun): Promise<void>;
  getRun(runId: string): Promise<StoredRun | null>;
  /** Newest first. */
  listRuns(limit: number): Promise<RunSummary[]>;
  /** In order. A browser that reconnects asks for the events after the last one it saw. */
  listEvents(runId: string, afterNumber?: number): Promise<StoredEvent[]>;
  /** Raw evidence. It can quote internal errors, so it is kept apart from what the user sees. */
  getEvidence(runId: string): Promise<RunEvidence | null>;
}
