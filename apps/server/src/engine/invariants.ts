import { z } from 'zod';
import type { TrackedState } from './state-tracker.js';

/**
 * A business rule is validated data, never executable code.
 * Only this template exists so far; other bugs will add their own.
 */
export const invariantRuleSchema = z.strictObject({
  id: z.string().min(1),
  type: z.literal('sum_not_greater_than'),
  sum: z.literal('successfulRefunds.amount'),
  limit: z.literal('successfulPayment.amount'),
});
export type InvariantRule = z.infer<typeof invariantRuleSchema>;

export const REFUND_WITHIN_PAYMENT: InvariantRule = {
  id: 'refund-within-payment',
  type: 'sum_not_greater_than',
  sum: 'successfulRefunds.amount',
  limit: 'successfulPayment.amount',
};

const RULE_TEXT: Record<InvariantRule['type'], string> = {
  sum_not_greater_than:
    'For every payment, the total of its successful refunds must never exceed the payment amount.',
};
export const describeRule = (rule: InvariantRule): string => RULE_TEXT[rule.type];

export interface RefundViolation {
  paymentId: string;
  limit: number;
  actual: number;
  refundIds: string[];
  /** The payment and refund steps that prove the violation. */
  steps: number[];
}

export type InvariantResult =
  | { ruleId: string; status: 'passed' }
  | { ruleId: string; status: 'unknown'; reason: string }
  | { ruleId: string; status: 'violated'; violations: RefundViolation[] };

/** Checks the rule separately for every payment, using arithmetic only. */
export function checkInvariant(rule: InvariantRule, state: TrackedState): InvariantResult {
  if (state.payments.size === 0) {
    return { ruleId: rule.id, status: 'unknown', reason: 'No successful payment observed.' };
  }

  const refunds = [...state.refunds.values()];
  const violations: RefundViolation[] = [];
  for (const payment of state.payments.values()) {
    const related = refunds.filter((refund) => refund.paymentId === payment.id);
    const actual = related.reduce((total, refund) => total + refund.amount, 0);
    if (actual > payment.amount) {
      violations.push({
        paymentId: payment.id,
        limit: payment.amount,
        actual,
        refundIds: related.map((refund) => refund.id),
        steps: [payment.step, ...related.map((refund) => refund.step)],
      });
    }
  }
  if (violations.length > 0) return { ruleId: rule.id, status: 'violated', violations };

  if (refunds.some((refund) => !state.payments.has(refund.paymentId))) {
    return {
      ruleId: rule.id,
      status: 'unknown',
      reason: 'A refund belongs to a payment that was not observed.',
    };
  }
  return { ruleId: rule.id, status: 'passed' };
}
