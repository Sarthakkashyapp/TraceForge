import { randomUUID } from 'node:crypto';
import type { ExecutionRecord } from './executor.js';
import type { InvariantRule } from './invariants.js';
import {
  findFirstViolation,
  runWorkflow,
  type InvariantCheck,
  type WorkflowResult,
} from './workflow-runner.js';
import type { ExecutionLimits, WorkflowStepInput } from './workflow.js';

export interface ReplaySandbox {
  id: string;
  baseUrl: string;
  close(): Promise<void>;
}

/**
 * Creates a new, empty target for each replay.
 * It is passed in, so the engine never learns how the shop was set up.
 */
export type StartReplaySandbox = () => Promise<ReplaySandbox>;

export type ReplayPurpose = 'reproduce' | 'minimize' | 'verify';

/**
 * "inconclusive" means a technical problem hid the answer.
 * It counts neither for nor against the bug.
 */
export type ReplayOutcome = 'reproduced' | 'not_reproduced' | 'inconclusive';

/** Everything needed to review one replay. Contains only JSON-safe data. */
export interface ReplayRecord {
  id: string;
  purpose: ReplayPurpose;
  /** Null when the sandbox could not start. */
  sandboxId: string | null;
  steps: WorkflowStepInput[];
  outcome: ReplayOutcome;
  reason: string;
  violation: InvariantCheck | null;
  bindings: Record<string, unknown>;
  history: ExecutionRecord[];
  startedAt: string;
  finishedAt: string;
}

function judge(result: WorkflowResult): { outcome: ReplayOutcome; reason: string } {
  const violation = findFirstViolation(result);
  if (violation) {
    return { outcome: 'reproduced', reason: `Rule violated after step ${violation.afterStep}.` };
  }
  const { outcome } = result;
  switch (outcome.status) {
    case 'completed':
      return { outcome: 'not_reproduced', reason: 'All steps ran without a violation.' };
    case 'cancelled':
      return { outcome: 'inconclusive', reason: 'The run was cancelled.' };
    case 'limit_reached':
      return { outcome: 'inconclusive', reason: 'The request limit was reached.' };
    case 'failed': {
      const reason = `Step ${outcome.step} failed: ${outcome.message}`;
      // The workflow itself is incomplete, for example its "create order" step was removed.
      const invalidWorkflow =
        outcome.code === 'UNKNOWN_BINDING' ||
        outcome.code === 'INVALID_STEP' ||
        outcome.code === 'INVALID_PATH_PARAMETER';
      return { outcome: invalidWorkflow ? 'not_reproduced' : 'inconclusive', reason };
    }
  }
}

/** Runs the steps once in a new sandbox and keeps the evidence. */
export async function replayWorkflow(options: {
  purpose: ReplayPurpose;
  steps: readonly WorkflowStepInput[];
  rule: InvariantRule;
  startSandbox: StartReplaySandbox;
  limits?: Partial<ExecutionLimits>;
  signal?: AbortSignal;
}): Promise<ReplayRecord> {
  const record: ReplayRecord = {
    id: `rpl_${randomUUID()}`,
    purpose: options.purpose,
    sandboxId: null,
    // Copied, so later changes by the caller cannot alter saved evidence.
    steps: structuredClone([...options.steps]),
    outcome: 'inconclusive',
    reason: '',
    violation: null,
    bindings: {},
    history: [],
    startedAt: new Date().toISOString(),
    finishedAt: '',
  };

  let sandbox: ReplaySandbox;
  try {
    sandbox = await options.startSandbox();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...record,
      reason: `The sandbox could not start: ${message}`,
      finishedAt: new Date().toISOString(),
    };
  }

  try {
    const result = await runWorkflow({
      baseUrl: sandbox.baseUrl,
      steps: record.steps,
      rules: [options.rule],
      limits: options.limits,
      signal: options.signal,
    });
    return {
      ...record,
      ...judge(result),
      sandboxId: sandbox.id,
      violation: findFirstViolation(result) ?? null,
      bindings: result.bindings,
      history: result.history,
      finishedAt: new Date().toISOString(),
    };
  } finally {
    await sandbox.close();
  }
}
