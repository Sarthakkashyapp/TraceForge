import { operations } from '../contracts/shop-api.js';
import { captureBindings, resolveBindings, type Bindings } from './bindings.js';
import { ExecutionError, NOT_SENT } from './execution-error.js';
import type { Attempt } from './investigation.js';
import type { WorkflowStep } from './workflow.js';

export interface ExcludedStep {
  /** The step's number in the original run. */
  step: number;
  reason: 'not_sent' | 'no_usable_response';
}

/** Recorded steps, rewritten so that they work in any new sandbox. */
export interface ReplayPlan {
  steps: WorkflowStep[];
  /** The original number of each step, in the same order. */
  stepNumbers: number[];
  excluded: ExcludedStep[];
}

/** Applies a change to every text value, including nested ones. */
function mapText(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map((item) => mapText(item, change));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapText(item, change)]),
    );
  }
  return value;
}

/** Repeats what the executor saved, including values captured before a capture failed. */
export function repeatCapture(step: WorkflowStep, response: unknown, bindings: Bindings): void {
  try {
    captureBindings(step.capture, response, bindings);
  } catch (error) {
    if (!(error instanceof ExecutionError)) throw error;
  }
}

/**
 * Turns the history of a run into steps for a fresh sandbox.
 *
 * Each step is first resolved to the values that were really sent. Then every ID created
 * during the run becomes a placeholder named after the step that created it, such as
 * "$step2.id". So real IDs, the agent's own placeholders and reused names all end up the same.
 * Fixed IDs, such as products, were not created by a step and stay as they are.
 *
 * Steps without a usable response are left out: no observed violation can depend on them.
 * The history itself is never changed.
 */
export function prepareReplay(attempts: readonly Attempt[]): ReplayPlan {
  const plan: ReplayPlan = { steps: [], stepNumbers: [], excluded: [] };
  const agentBindings: Bindings = new Map();
  const createdIds = new Map<string, { placeholder: string; creator: WorkflowStep }>();

  const usePlaceholders = (value: unknown) =>
    mapText(resolveBindings(value, agentBindings), (text) => {
      const created = createdIds.get(text);
      if (!created) return text;
      // Captured only when a later step needs it, which keeps the steps short.
      created.creator.capture[created.placeholder] = 'response.id';
      return created.placeholder;
    });

  for (const { number, step, record, error } of attempts) {
    if (!record) {
      const notSent = error !== null && NOT_SENT.has(error.code);
      plan.excluded.push({ step: number, reason: notSent ? 'not_sent' : 'no_usable_response' });
      continue;
    }

    const prepared: WorkflowStep = {
      operationId: step.operationId,
      actor: step.actor,
      pathParams: usePlaceholders(step.pathParams) as WorkflowStep['pathParams'],
      ...(step.body && { body: usePlaceholders(step.body) as WorkflowStep['body'] }),
      // The agent's captures are not needed any more, so a failed one cannot stop a replay.
      capture: {},
    };
    plan.steps.push(prepared);
    plan.stepNumbers.push(number);

    if (!record.response.ok) continue;
    repeatCapture(step, record.response.body, agentBindings);
    if (operations[step.operationId].changesState) {
      const { id } = record.response.body as { id: string };
      if (!createdIds.has(id)) {
        createdIds.set(id, { placeholder: `$step${number}.id`, creator: prepared });
      }
    }
  }
  return plan;
}
