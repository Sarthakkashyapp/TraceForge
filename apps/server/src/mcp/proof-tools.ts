import type { Investigation } from '../engine/investigation.js';
import type { InvariantRule } from '../engine/invariants.js';
import { countRequests, proveFailure } from '../engine/proof.js';
import { prepareReplay, type ReplayPlan } from '../engine/replay-steps.js';
import { replayWorkflow, type StartReplaySandbox } from '../engine/replay.js';
import type { PolicyGuard } from '../policy/policy-guard.js';
import { tools, type ToolOutput } from './tools.js';

export interface ProofContext {
  investigation: Investigation;
  guard: PolicyGuard;
  /** Creates a new shop with this run's hidden settings, which stay in the backend. */
  startSandbox: StartReplaySandbox;
  /** Aborted when the user cancels the run. Replays and proofs then stop early. */
  signal?: AbortSignal;
}

/** The request made no sense for this run. The message is safe to show to the agent. */
export class ProofRequestError extends Error {
  constructor(
    readonly code: 'UNKNOWN_RULE' | 'NOTHING_TO_REPLAY' | 'NO_VIOLATION' | 'EVIDENCE_INCOMPLETE',
    message: string,
  ) {
    super(message);
    this.name = 'ProofRequestError';
  }
}

function prepare({ investigation, guard }: ProofContext, ruleId: string) {
  const rule = investigation.rules.find((item) => item.id === ruleId);
  if (!rule) throw new ProofRequestError('UNKNOWN_RULE', 'This run has no rule with that ID.');
  const plan = prepareReplay(investigation.attempts);
  if (plan.steps.length === 0) {
    throw new ProofRequestError('NOTHING_TO_REPLAY', 'No request in this run can be replayed.');
  }
  // The approval may have become narrower since these steps first ran.
  for (const step of plan.steps) guard.checkApproval(step.operationId, step.actor);
  return { rule, plan, limits: { ...investigation.limits, maxRequests: plan.steps.length } };
}

function requireViolation(investigation: Investigation, rule: InvariantRule): void {
  const current = investigation.checkRules().find((result) => result.ruleId === rule.id);
  if (current?.status === 'unknown') {
    // Not the same as a pass, so the agent must not read it as one.
    throw new ProofRequestError(
      'EVIDENCE_INCOMPLETE',
      `The evidence for this rule is incomplete, so it has neither passed nor failed. ${current.reason}`,
    );
  }
  if (current?.status !== 'violated') {
    throw new ProofRequestError(
      'NO_VIOLATION',
      'This rule is not violated in this run, so there is no failure to minimize.',
    );
  }
}

const originalNumber = (plan: ReplayPlan, position: number) => plan.stepNumbers[position - 1]!;

/** Repeats the whole run once. This tests a suspicion; it never verifies a bug. */
export async function replayRun(
  context: ProofContext,
  ruleId: string,
): Promise<ToolOutput<'replay_workflow'>> {
  const { investigation, guard, startSandbox, signal } = context;
  const { rule, plan, limits } = prepare(context, ruleId);
  guard.reserveReplay(plan.steps.length);
  const replay = await replayWorkflow({
    purpose: 'reproduce',
    steps: plan.steps,
    rule,
    startSandbox,
    limits,
    signal,
  });
  investigation.replays.push({ plan, replay });

  const result = replay.violation?.result;
  // The full reason stays in the backend: it may quote an internal error or address.
  return tools.replay_workflow.outputSchema.parse({
    ruleId,
    outcome: replay.outcome,
    violations: (result?.status === 'violated' ? result.violations : []).map((violation) => ({
      limit: violation.limit,
      actual: violation.actual,
      steps: violation.steps.map((position) => originalNumber(plan, position)),
    })),
    replayedSteps: plan.stepNumbers,
    excludedSteps: plan.excluded,
    remainingReplays: guard.remainingReplays,
  });
}

/** Reproduces, minimizes and verifies the failure with the existing proof engine. */
export async function minimizeRun(
  context: ProofContext,
  ruleId: string,
): Promise<ToolOutput<'minimize_failure'>> {
  const { investigation, guard, startSandbox, signal } = context;
  const { rule, plan, limits } = prepare(context, ruleId);
  requireViolation(investigation, rule);

  const { maxReplays, maxRequests } = guard.takeBudgetForProof(plan.steps.length);
  const proof = await proveFailure({
    steps: plan.steps,
    rule,
    startSandbox,
    maxReplays,
    maxRequests,
    limits,
    signal,
  });
  // Not reached after an unexpected error, so an unclear count is never given back.
  guard.returnBudget({
    replays: maxReplays - proof.replays.length,
    requests: maxRequests - countRequests(proof.replays),
  });
  investigation.proofs.push({ plan, proof });

  const { minimization } = proof;
  return tools.minimize_failure.outputSchema.parse({
    ruleId,
    status: proof.status,
    minimization: minimization?.status ?? null,
    incompleteReason: minimization?.incompleteReason ?? null,
    steps: (minimization?.steps ?? []).map((step, index) => ({
      step: originalNumber(plan, minimization!.keptSteps[index]!),
      ...step,
    })),
    verification: proof.verification,
    replaysUsed: proof.replays.length,
    excludedSteps: plan.excluded,
    remainingReplays: guard.remainingReplays,
  });
}
