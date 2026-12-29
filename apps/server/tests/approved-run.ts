import type { AgentEvent } from '../src/agent/agent.js';
import {
  startInvestigation,
  type SandboxInvestigation,
} from '../src/agent/investigate-sandbox.js';
import type { InvestigationPlan } from '../src/agent/plan.js';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import type { ApprovalDecision, ApprovalRequest } from '../src/policy/approval-gate.js';
import type { FakeReply } from './fake-gemini.js';

/** Uses every operation, so tests of the later steps are not limited by the plan. */
export const validPlan: InvestigationPlan = {
  objective: 'Find out whether refunds can exceed a payment.',
  ruleIds: [REFUND_WITHIN_PAYMENT.id],
  steps: operationIdSchema.options.map((operationId) => ({
    operationId,
    actor: 'userA',
    purpose: `Use ${operationId}.`,
  })),
};

/** Costs no tokens, so token limits in other tests count only the later replies. */
export const planReply = (plan: object = validPlan): FakeReply => ({
  exactBody: {
    status: 'requires_action',
    steps: [{ type: 'function_call', id: 'plan', name: 'propose_plan', arguments: plan }],
    usage: { total_tokens: 0 },
  },
});

export const answerTo = (
  { runId, approvalId, fingerprint }: ApprovalRequest,
  decision: ApprovalDecision['decision'] = 'approve',
): ApprovalDecision => ({ runId, approvalId, fingerprint, decision });

/** Plays a user who approves the plan, after the graph has really paused. */
export function runApproved(options: SandboxInvestigation) {
  const run = startInvestigation({
    ...options,
    onEvent: (event: AgentEvent) => {
      options.onEvent?.(event);
      if (event.type === 'approval_requested') {
        setTimeout(() => run.decide(answerTo(event.request)), 5);
      }
    },
  });
  return run.result;
}
