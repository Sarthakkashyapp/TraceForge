import { z } from 'zod';
import {
  mockUserSchema,
  operationIdSchema,
  operations,
  type MockUser,
  type OperationId,
} from '../contracts/shop-api.js';
import { toJsonSchema } from '../contracts/openapi.js';
import { describeRule, type InvariantRule } from '../engine/invariants.js';
import type { ModelReply } from '../llm/gemini.js';
import type { ApprovalScope, ScopeLimits } from '../policy/approval-gate.js';

export const MAX_PLAN_STEPS = 20;
export const PLAN_TOOL = 'propose_plan';

/** Control, invisible and direction-changing characters could disguise text on the approval screen. */
const HIDDEN_CHARACTER = /[\p{C}\p{Zl}\p{Zp}]/u;
const plainText = (maxLength: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(maxLength)
    .refine((text) => !HIDDEN_CHARACTER.test(text));

/** Strict, so a plan with limits, approvals or any other extra field is refused. */
export const planSchema = z.strictObject({
  objective: plainText(300),
  ruleIds: z.array(z.string()).min(1).max(10),
  steps: z
    .array(
      z.strictObject({
        operationId: operationIdSchema,
        actor: mockUserSchema,
        purpose: plainText(200),
      }),
    )
    .min(1)
    .max(MAX_PLAN_STEPS),
});
export type InvestigationPlan = z.infer<typeof planSchema>;

/**
 * Gemini has rejected an unusual schema before, so it sees only the shape. The sizes are in
 * its instructions, and planSchema still enforces them.
 */
const SIZE_KEYWORDS = new Set(['minLength', 'maxLength', 'minItems', 'maxItems']);
const planShape = JSON.parse(
  JSON.stringify(toJsonSchema(planSchema, 'input'), (key, value: unknown) =>
    SIZE_KEYWORDS.has(key) ? undefined : value,
  ),
) as object;

/** Offered to Gemini only while planning. It is not an MCP tool and runs nothing. */
export const planTool = {
  name: PLAN_TOOL,
  description: 'Propose the investigation plan. This sends no request.',
  inputSchema: planShape,
};

/** Set by the backend for one run. A plan can only choose from this. */
export interface PlanContext {
  rules: readonly InvariantRule[];
  operationIds: readonly OperationId[];
  actors: readonly MockUser[];
  maxRequestsPerOperation: number;
  limits: ScopeLimits;
}

/** Without these operations, a run can only end as "not tested". */
const REQUIRED_OPERATIONS: Record<InvariantRule['type'], readonly OperationId[]> = {
  sum_not_greater_than: ['createOrder', 'createPayment', 'createRefund'],
};

export type PlanReview =
  | { ok: true; plan: InvestigationPlan; scope: ApprovalScope }
  | { ok: false; problems: string[] };

/** Fixed text only: the value itself could hold anything. */
function describeIssue({ code, path }: z.core.$ZodIssue): string {
  const field = path.join('.') || 'plan';
  if (code === 'unrecognized_keys') return `${field}: has a field that is not allowed.`;
  if (code === 'too_big') return `${field}: is too long or has too many items.`;
  if (code === 'too_small') return `${field}: is empty.`;
  if (code === 'custom') return `${field}: contains hidden or control characters.`;
  return `${field}: is missing or has a value that is not allowed.`;
}

function findProblems(plan: InvestigationPlan, context: PlanContext): string[] {
  const problems: string[] = [];
  const ruleIds = new Set(plan.ruleIds);
  const runRules = context.rules.map(({ id }) => id);
  // Every rule, because a rule that was silently left out would never be reported.
  if (ruleIds.size !== plan.ruleIds.length || !runRules.every((id) => ruleIds.has(id)) || ruleIds.size !== runRules.length) {
    problems.push(`ruleIds: must list each rule of this run once: ${runRules.join(', ')}.`);
  }

  const counts = new Map<OperationId, number>();
  plan.steps.forEach(({ operationId, actor }, index) => {
    if (!context.operationIds.includes(operationId)) {
      problems.push(`steps.${index}.operationId: is not available in this run.`);
    }
    if (!context.actors.includes(actor)) {
      problems.push(`steps.${index}.actor: is not available in this run.`);
    }
    counts.set(operationId, (counts.get(operationId) ?? 0) + 1);
  });
  for (const [operationId, count] of counts) {
    if (count > context.maxRequestsPerOperation) {
      problems.push(`steps: ${operationId} is planned more than ${context.maxRequestsPerOperation} times.`);
    }
  }
  if (plan.steps.length > context.limits.maxRequests) {
    problems.push(`steps: has more than ${context.limits.maxRequests} requests.`);
  }
  const missing = new Set(
    context.rules.flatMap(({ type }) => REQUIRED_OPERATIONS[type]).filter((id) => !counts.has(id)),
  );
  if (missing.size > 0) problems.push(`steps: cannot test the rules without ${[...missing].join(', ')}.`);
  return problems;
}

/** What the plan would allow. Every number and every "changes data" flag comes from our code. */
function buildScope(plan: InvestigationPlan, context: PlanContext): ApprovalScope {
  return {
    rules: context.rules.map((rule) => ({ ...rule, description: describeRule(rule) })),
    actors: [...new Set(plan.steps.map(({ actor }) => actor))],
    operations: [...new Set(plan.steps.map(({ operationId }) => operationId))].map((operationId) => {
      const { method, path, changesState } = operations[operationId];
      return { operationId, method, path, changesState, maxRequests: context.maxRequestsPerOperation };
    }),
    limits: { ...context.limits },
  };
}

/** Checks Gemini's whole answer. Only a complete, valid plan reaches the user. */
export function reviewPlan(reply: Pick<ModelReply, 'calls'>, context: PlanContext): PlanReview {
  const [call, ...others] = reply.calls;
  if (!call || others.length > 0 || call.name !== PLAN_TOOL) {
    return { ok: false, problems: [`Answer with exactly one ${PLAN_TOOL} call and no other tool.`] };
  }
  const parsed = planSchema.safeParse(call.arguments);
  if (!parsed.success) return { ok: false, problems: parsed.error.issues.map(describeIssue).slice(0, 10) };
  const problems = findProblems(parsed.data, context);
  if (problems.length > 0) return { ok: false, problems: problems.slice(0, 10) };
  return { ok: true, plan: parsed.data, scope: buildScope(parsed.data, context) };
}
