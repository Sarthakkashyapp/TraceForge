import type { InvariantRule } from './invariants.js';
import { minimizeSteps, type MinimizationResult } from './minimizer.js';
import {
  replayWorkflow,
  type ReplayPurpose,
  type ReplayRecord,
  type StartReplaySandbox,
} from './replay.js';
import type { ExecutionLimits, WorkflowStepInput } from './workflow.js';

export const REQUIRED_VERIFICATIONS = 3;
export const DEFAULT_MAX_REPLAYS = 30;
/** One reproduction, then the final verification. */
export const MIN_PROOF_REPLAYS = 1 + REQUIRED_VERIFICATIONS;

export interface ProofResult {
  /**
   * verified:       the minimized workflow failed in every final replay
   * unstable:       at least one final replay did not fail
   * not_reproduced: the original workflow did not fail in a fresh sandbox
   * inconclusive:   technical problems prevented a clear answer
   */
  status: 'verified' | 'unstable' | 'not_reproduced' | 'inconclusive';
  rule: InvariantRule;
  originalSteps: WorkflowStepInput[];
  minimization: MinimizationResult<WorkflowStepInput> | null;
  /** Counts final replays only. Technical failures are not counted as conclusive. */
  verification: { reproduced: number; conclusive: number; required: number };
  /** Every replay, including technical failures, in the order it ran. */
  replays: ReplayRecord[];
}

/** Reproduces a suspected failure, minimizes it, then verifies it in new sandboxes. */
export async function proveFailure(options: {
  steps: readonly WorkflowStepInput[];
  rule: InvariantRule;
  startSandbox: StartReplaySandbox;
  maxReplays?: number;
  limits?: Partial<ExecutionLimits>;
  /** Stops new replays. What already ran is kept, and too few final replays stay inconclusive. */
  signal?: AbortSignal;
}): Promise<ProofResult> {
  const { rule, startSandbox, limits, signal, maxReplays = DEFAULT_MAX_REPLAYS } = options;
  if (maxReplays < MIN_PROOF_REPLAYS) {
    throw new RangeError(`maxReplays must be at least ${MIN_PROOF_REPLAYS}.`);
  }

  const originalSteps = structuredClone([...options.steps]);
  const replays: ReplayRecord[] = [];
  const verification = { reproduced: 0, conclusive: 0, required: REQUIRED_VERIFICATIONS };
  let minimization: ProofResult['minimization'] = null;

  // Replays are independent only if every sandbox is new. A reused one makes its replay
  // inconclusive, so it can never count toward the final verification.
  const usedSandboxes = new Set<string>();
  const startNewSandbox: StartReplaySandbox = async () => {
    const sandbox = await startSandbox();
    if (usedSandboxes.has(sandbox.id)) throw new Error('This sandbox was already used.');
    usedSandboxes.add(sandbox.id);
    return sandbox;
  };

  const replay = async (purpose: ReplayPurpose, steps: WorkflowStepInput[]) => {
    const record = await replayWorkflow({
      purpose,
      steps,
      rule,
      startSandbox: startNewSandbox,
      limits,
      signal,
    });
    replays.push(record);
    return record;
  };
  const finish = (status: ProofResult['status']): ProofResult => ({
    status,
    rule,
    originalSteps,
    minimization,
    verification,
    replays,
  });

  const first = await replay('reproduce', originalSteps);
  if (first.outcome !== 'reproduced') return finish(first.outcome);

  minimization = await minimizeSteps(originalSteps, async (candidate) => {
    if (signal?.aborted) return 'cancelled';
    // Always leave enough replays for the final verification.
    if (replays.length >= maxReplays - REQUIRED_VERIFICATIONS) return 'replay_limit';
    const { id, outcome } = await replay('minimize', candidate);
    return { replayId: id, outcome };
  });

  // Minimization replays do not count here: the final proof always starts from zero.
  while (
    verification.conclusive < REQUIRED_VERIFICATIONS &&
    replays.length < maxReplays &&
    !signal?.aborted
  ) {
    const { outcome } = await replay('verify', minimization.steps);
    if (outcome === 'inconclusive') continue;
    verification.conclusive += 1;
    if (outcome === 'reproduced') verification.reproduced += 1;
  }

  if (verification.reproduced < verification.conclusive) return finish('unstable');
  return finish(verification.conclusive === REQUIRED_VERIFICATIONS ? 'verified' : 'inconclusive');
}
