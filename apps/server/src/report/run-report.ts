import type { AgentResult } from '../agent/agent.js';
import type { ApprovalRecord } from '../policy/approval-gate.js';
import { operations, type MockUser, type OperationId } from '../contracts/shop-api.js';
import type { ExecutionRecord } from '../engine/executor.js';
import { outcomeIsUncertain, type Investigation } from '../engine/investigation.js';
import { describeRule, type RefundViolation } from '../engine/invariants.js';
import {
  explainUntestedLimit,
  listRefundAttempts,
  type RefundAttempt,
} from '../engine/refund-evidence.js';
import type { ReplayOutcome } from '../engine/replay.js';

type SavedProof = Investigation['proofs'][number];

/** One request of the run, as it was really sent and answered. */
export interface ReportedOperation {
  step: number;
  operationId: OperationId;
  actor: MockUser;
  /** Null when no usable response arrived, or when nothing was sent. See errorCode. */
  request: ExecutionRecord['request'] | null;
  response: ExecutionRecord['response'] | null;
  durationMs: number | null;
  errorCode: string | null;
}

export interface ReproductionStep {
  /** The step's number in the original run. */
  step: number;
  operationId: OperationId;
  actor: MockUser;
  method: string;
  /** With placeholders, so it works in any new copy of the API. */
  path: string;
  body: Record<string, unknown> | null;
  capture: Record<string, string>;
}

export interface ReportedProof {
  status: SavedProof['proof']['status'];
  /** Null when the failure could not be reproduced, so nothing was shortened. */
  minimization: 'one_minimal' | 'incomplete' | null;
  incompleteReason: 'replay_limit' | 'request_limit' | 'inconclusive_replay' | 'cancelled' | null;
  /** Every attempt to leave out one step, in order. "reproduced" means the step was not needed. */
  removals: { step: number; operationId: OperationId; outcome: ReplayOutcome }[];
  steps: ReproductionStep[];
  verification: {
    reproduced: number;
    conclusive: number;
    required: number;
    /** How many different copies of the API the final replays used. */
    separateCopies: number;
    replays: {
      number: number;
      outcome: ReplayOutcome;
      violations: Pick<RefundViolation, 'paymentId' | 'limit' | 'actual'>[];
      responses: { operationId: OperationId; status: number }[];
    }[];
  };
}

/**
 * verified:  code saw the rule broken and reproduced it in every final replay.
 * observed:  code saw the rule broken in this run, but has no successful proof.
 * suspected: something needs attention, but no rule was seen to break.
 */
export type Finding =
  | {
      level: 'verified' | 'observed';
      ruleId: string;
      text: string;
      violations: RefundViolation[];
      /** Null when no proof finished. */
      proof: ReportedProof | null;
    }
  | {
      level: 'suspected';
      kind: 'server_error' | 'unknown_outcome';
      step: number;
      operationId: OperationId;
      text: string;
    };

/**
 * passed:     the refund limit was challenged, and it held.
 * not_tested: nothing broke, but nothing challenged the limit either.
 * unknown:    a missing or unclear answer hides the result.
 */
export interface ReportedRule {
  ruleId: string;
  description: string;
  status: 'passed' | 'violated' | 'unknown' | 'not_tested';
  /** Always set for unknown and not_tested. */
  reason: string | null;
}

export interface RunReport {
  outcome: AgentResult['verdict'];
  /** Fixed text for the outcome. */
  summary: string;
  /** False when the run was cancelled, failed or reached a limit. */
  complete: boolean;
  stopReason: AgentResult['stopReason'];
  errorCode: string | null;
  /** The plan and what the user decided. Null when no valid plan was proposed. */
  approval: ApprovalRecord | null;
  rules: ReportedRule[];
  findings: Finding[];
  operations: ReportedOperation[];
  refunds: RefundAttempt[];
  /** What a reader must know before trusting the outcome. */
  limitations: string[];
  usage: AgentResult['usage'];
}

const SUMMARY: Record<RunReport['outcome'], string> = {
  bug_verified: 'A business rule was broken, and the failure was reproduced in separate copies of the API.',
  violation_not_verified: 'A business rule was broken in this run, but the failure is not independently verified.',
  no_violation_found:
    'The rules were tested and no broken rule was observed. This does not prove that the API is correct.',
  inconclusive: 'The evidence or the investigation is incomplete, so there is no conclusion.',
};

function describeProof({ plan, proof }: SavedProof): ReportedProof {
  const { minimization, verification } = proof;
  const finalReplays = proof.replays.filter((replay) => replay.purpose === 'verify');
  const copies = finalReplays.flatMap(({ sandboxId }) => (sandboxId === null ? [] : [sandboxId]));
  return {
    status: proof.status,
    minimization: minimization?.status ?? null,
    incompleteReason: minimization?.incompleteReason ?? null,
    removals: (minimization?.attempts ?? []).map(({ removedStep, outcome }) => ({
      step: plan.stepNumbers[removedStep - 1]!,
      operationId: plan.steps[removedStep - 1]!.operationId,
      outcome,
    })),
    steps: (minimization?.steps ?? []).map((step, index) => {
      const { method, path } = operations[step.operationId];
      return {
        step: plan.stepNumbers[minimization!.keptSteps[index]! - 1]!,
        operationId: step.operationId,
        actor: step.actor,
        method,
        path: path.replace(/\{(\w+)\}/g, (_match, name: string) => step.pathParams?.[name] ?? `{${name}}`),
        body: step.body ? structuredClone(step.body) : null,
        capture: { ...step.capture },
      };
    }),
    verification: {
      ...verification,
      separateCopies: new Set(copies).size,
      // The replay's reason and sandbox ID stay in the backend: they can hold internal details.
      replays: finalReplays.map(({ outcome, violation, history }, index) => ({
        number: index + 1,
        outcome,
        violations: (violation?.result.status === 'violated' ? violation.result.violations : []).map(
          ({ paymentId, limit, actual }) => ({ paymentId, limit, actual }),
        ),
        responses: history.map(({ operationId, response }) => ({ operationId, status: response.status })),
      })),
    },
  };
}

/** The rule check only says that nothing broke. This also asks whether the rule was tested. */
function judgeRules(investigation: Investigation, refunds: RefundAttempt[]): ReportedRule[] {
  const checks = investigation.checkRules();
  // After an unclear request, "unknown" is the honest answer, even if no payment was seen.
  const nothingPaid =
    investigation.state.payments.size === 0 && !investigation.attempts.some(outcomeIsUncertain);
  return investigation.rules.map((rule, index) => {
    const check = checks[index]!;
    const about = { ruleId: rule.id, description: describeRule(rule) };
    if (nothingPaid) {
      const reason = 'No successful payment was observed, so there was no refund limit to challenge.';
      return { ...about, status: 'not_tested', reason };
    }
    if (check.status === 'unknown') return { ...about, status: 'unknown', reason: check.reason };
    const untested = check.status === 'passed' ? explainUntestedLimit(refunds) : null;
    if (untested) return { ...about, status: 'not_tested', reason: untested };
    return { ...about, status: check.status, reason: null };
  });
}

function findBrokenRules(investigation: Investigation, result: AgentResult): Finding[] {
  return investigation.checkRules().flatMap((rule): Finding[] => {
    if (rule.status !== 'violated') return [];
    const proofs = investigation.proofs.filter(({ proof }) => proof.rule.id === rule.ruleId);
    // Only a proof that the run itself received can verify a finding.
    const accepted = result.proofs.some(
      ({ ruleId, status }) => ruleId === rule.ruleId && status === 'verified',
    );
    const verified = accepted ? proofs.find(({ proof }) => proof.status === 'verified') : undefined;
    const shown = verified ?? proofs.findLast(({ proof }) => proof.status !== 'verified');
    const [first] = rule.violations;
    return [
      {
        level: verified ? 'verified' : 'observed',
        ruleId: rule.ruleId,
        text: `Refunds of ${first!.actual} were accepted for a payment of ${first!.limit}.`,
        violations: rule.violations,
        proof: shown ? describeProof(shown) : null,
      },
    ];
  });
}

function findSuspicions({ attempts }: Investigation): Finding[] {
  return attempts.flatMap((attempt): Finding[] => {
    const { number: step, record } = attempt;
    const { operationId } = attempt.step;
    if (record && record.response.status >= 500) {
      const effect = operations[operationId].changesState
        ? 'so it is not known whether data changed'
        : 'which is not a normal answer to a valid request';
      const text = `The API answered ${record.response.status}, ${effect}.`;
      return [{ level: 'suspected', kind: 'server_error', step, operationId, text }];
    }
    if (!outcomeIsUncertain(attempt)) return [];
    const text = 'No usable response arrived, so it is not known whether data changed.';
    return [{ level: 'suspected', kind: 'unknown_outcome', step, operationId, text }];
  });
}

/** Reasons that end a run before anything is tested. */
const NOTHING_TESTED: Partial<Record<AgentResult['stopReason'], string>> = {
  plan_invalid: 'No valid plan was proposed, so nothing was tested.',
  plan_rejected: 'The user rejected the plan, so nothing was tested.',
  approval_expired: 'The plan was not approved in time, so nothing was tested.',
  not_approved: 'The run had no approval, so it was stopped.',
};

function listLimitations(result: AgentResult, complete: boolean, refunds: RefundAttempt[]): string[] {
  const limitations: string[] = [];
  const nothingTested = NOTHING_TESTED[result.stopReason];
  if (nothingTested) {
    limitations.push(nothingTested);
  } else if (result.stopReason === 'cancelled') {
    limitations.push('The run was cancelled. Only evidence collected before that is included.');
  } else if (!complete) {
    limitations.push(`The run ended early (${result.stopReason}), so some ideas were not tested.`);
  }
  if (refunds.some(({ outcome }) => outcome === 'unknown')) {
    limitations.push('A refund has an unknown outcome, so later balances of its payment are unknown.');
  }
  return limitations;
}

/**
 * Builds the report from recorded evidence, using code only. Gemini writes no part of it,
 * and its closing text is left out, because it is a claim and not evidence.
 */
export function buildRunReport(
  investigation: Investigation,
  result: AgentResult,
  approval: ApprovalRecord | null = null,
): RunReport {
  const broken = findBrokenRules(investigation, result);
  const refunds = listRefundAttempts(investigation.attempts);
  const complete = result.stopReason === 'model_finished' || result.stopReason === 'proof_verified';
  const rules = judgeRules(investigation, refunds);
  const allPassed = rules.length > 0 && rules.every(({ status }) => status === 'passed');
  // The backend's own evidence decides, even if the agent's tools could not read it at the end.
  const outcome: RunReport['outcome'] = broken.some(({ level }) => level === 'verified')
    ? 'bug_verified'
    : broken.length > 0
      ? 'violation_not_verified'
      : result.verdict === 'no_violation_found' && complete && allPassed
        ? 'no_violation_found'
        : 'inconclusive';

  return {
    outcome,
    summary: SUMMARY[outcome],
    complete,
    stopReason: result.stopReason,
    errorCode: result.errorCode,
    approval: structuredClone(approval),
    rules,
    findings: [...broken, ...findSuspicions(investigation)],
    operations: investigation.attempts.map(({ number, step, record, error }) => ({
      step: number,
      operationId: step.operationId,
      actor: step.actor,
      request: record && structuredClone(record.request),
      response: record && structuredClone(record.response),
      durationMs: record?.durationMs ?? null,
      errorCode: error?.code ?? null,
    })),
    refunds,
    limitations: listLimitations(result, complete, refunds),
    usage: { ...result.usage },
  };
}
