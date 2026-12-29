import type { ReplayOutcome } from './replay.js';

export interface MinimizationAttempt {
  /** Step number in the original workflow, starting at 1. */
  removedStep: number;
  replayId: string;
  outcome: ReplayOutcome;
}

export interface MinimizationResult<Step> {
  steps: Step[];
  /** Original numbers of the steps that remain. */
  keptSteps: number[];
  /**
   * "one_minimal": removing any single remaining step makes the failure disappear.
   * This does not promise the shortest possible workflow.
   */
  status: 'one_minimal' | 'incomplete';
  incompleteReason: 'replay_limit' | 'request_limit' | 'inconclusive_replay' | 'cancelled' | null;
  attempts: MinimizationAttempt[];
}

/** Tries a shorter workflow, or says why it cannot try any more. */
export type TestCandidate<Step> = (
  steps: Step[],
) => Promise<{ replayId: string; outcome: ReplayOutcome } | 'replay_limit' | 'request_limit' | 'cancelled'>;

/**
 * Removes one step at a time and keeps the removal only if the failure remains.
 * After every successful removal, all remaining steps must be tested again,
 * because a step that was needed before may no longer be needed.
 */
export async function minimizeSteps<Step>(
  original: readonly Step[],
  test: TestCandidate<Step>,
): Promise<MinimizationResult<Step>> {
  let kept = original.map((step, index) => ({ step, number: index + 1 }));
  const attempts: MinimizationAttempt[] = [];
  let position = 0;
  let testedSinceRemoval = 0;
  let incompleteReason: MinimizationResult<Step>['incompleteReason'] = null;

  while (kept.length > 1 && testedSinceRemoval < kept.length) {
    position %= kept.length;
    const removed = kept[position]!;
    const candidate = kept.filter((entry) => entry !== removed);

    const result = await test(candidate.map((entry) => entry.step));
    if (typeof result === 'string') {
      incompleteReason = result;
      break;
    }
    attempts.push({ removedStep: removed.number, ...result });

    if (result.outcome === 'reproduced') {
      kept = candidate;
      testedSinceRemoval = 0;
      incompleteReason = null;
    } else {
      // Without a clear answer we keep the step, but cannot claim it is necessary.
      if (result.outcome === 'inconclusive') incompleteReason = 'inconclusive_replay';
      testedSinceRemoval += 1;
      position += 1;
    }
  }

  return {
    steps: kept.map((entry) => entry.step),
    keptSteps: kept.map((entry) => entry.number),
    status: incompleteReason === null ? 'one_minimal' : 'incomplete',
    incompleteReason,
    attempts,
  };
}
