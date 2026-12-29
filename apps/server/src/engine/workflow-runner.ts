import type { Bindings } from './bindings.js';
import { ExecutionError, type ExecutionErrorCode } from './execution-error.js';
import { executeStep, type ExecutionRecord } from './executor.js';
import { checkInvariant, type InvariantResult, type InvariantRule } from './invariants.js';
import { createTrackedState, trackExecution, type TrackedState } from './state-tracker.js';
import {
  DEFAULT_LIMITS,
  workflowStepSchema,
  type ExecutionLimits,
  type WorkflowStep,
  type WorkflowStepInput,
} from './workflow.js';

export interface InvariantCheck {
  afterStep: number;
  result: InvariantResult;
}

export interface WorkflowResult {
  /** "completed" means every step ran, not that the API behaved correctly. */
  outcome:
    | { status: 'completed' }
    | { status: 'limit_reached'; nextStep: number }
    | { status: 'cancelled'; nextStep: number }
    | { status: 'failed'; step: number; code: ExecutionErrorCode; message: string };
  history: ExecutionRecord[];
  checks: InvariantCheck[];
  state: TrackedState;
  /** The real value of each placeholder in this run. */
  bindings: Record<string, unknown>;
}

/** Runs steps in order and checks every rule after each response. */
export async function runWorkflow(options: {
  baseUrl: string;
  steps: readonly WorkflowStepInput[];
  rules: readonly InvariantRule[];
  limits?: Partial<ExecutionLimits>;
  /** Checked before each step. A request already sent finishes, so its result stays known. */
  signal?: AbortSignal;
}): Promise<WorkflowResult> {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const bindings: Bindings = new Map();
  const state = createTrackedState();
  const history: ExecutionRecord[] = [];
  const checks: InvariantCheck[] = [];
  const finish = (outcome: WorkflowResult['outcome']): WorkflowResult => ({
    outcome,
    history,
    checks,
    state,
    bindings: Object.fromEntries(bindings),
  });

  // Validate everything first, so a bad later step cannot leave a half-run workflow.
  const steps: WorkflowStep[] = [];
  for (const [index, input] of options.steps.entries()) {
    const parsed = workflowStepSchema.safeParse(input);
    if (!parsed.success) {
      return finish({
        status: 'failed',
        step: index + 1,
        code: 'INVALID_STEP',
        message: parsed.error.issues.map((issue) => issue.message).join('; '),
      });
    }
    steps.push(parsed.data);
  }

  for (const [index, step] of steps.entries()) {
    const stepNumber = index + 1;
    if (options.signal?.aborted) return finish({ status: 'cancelled', nextStep: stepNumber });
    if (index >= limits.maxRequests) {
      return finish({ status: 'limit_reached', nextStep: stepNumber });
    }
    try {
      const record = await executeStep({
        baseUrl: options.baseUrl,
        stepNumber,
        step,
        bindings,
        limits,
      });
      history.push(record);
      trackExecution(state, record);
    } catch (error) {
      if (!(error instanceof ExecutionError)) throw error;
      return finish({
        status: 'failed',
        step: stepNumber,
        code: error.code,
        message: error.message,
      });
    }
    for (const rule of options.rules) {
      checks.push({ afterStep: stepNumber, result: checkInvariant(rule, state) });
    }
  }
  return finish({ status: 'completed' });
}

export function findFirstViolation(result: WorkflowResult): InvariantCheck | undefined {
  return result.checks.find((check) => check.result.status === 'violated');
}
