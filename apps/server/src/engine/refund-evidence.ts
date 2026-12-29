import { apiErrorSchema, refundSchema, type MockUser } from '../contracts/shop-api.js';
import { resolveBindings, type Bindings } from './bindings.js';
import { NOT_SENT } from './execution-error.js';
import { outcomeIsUncertain, type Attempt } from './investigation.js';
import { repeatCapture } from './replay-steps.js';
import { createTrackedState, trackExecution } from './state-tracker.js';

/** One refund request. Anything that was not observed is null, never a guess. */
export interface RefundAttempt {
  /** The request's number in the run. */
  step: number;
  actor: MockUser;
  /** The payment ID that was sent. Null if nothing was sent. */
  paymentId: string | null;
  /** The step that created the payment. Null if the run did not see it being created. */
  paymentStep: number | null;
  paymentAmount: number | null;
  requestedAmount: number | null;
  /**
   * accepted: the API confirmed the refund. refused: it answered 4xx.
   * unknown:  the refund may or may not have happened. not_sent: the request never left.
   */
  outcome: 'accepted' | 'refused' | 'unknown' | 'not_sent';
  /** The amount the API confirmed. */
  acceptedAmount: number | null;
  /**
   * The payment minus every refund confirmed so far. Calculated by us, not reported by the API.
   * Below zero means too much was refunded. Null once an earlier refund has an unknown outcome.
   */
  remainingBefore: number | null;
  remainingAfter: number | null;
  /**
   * single:   more than the whole payment, so wrong by itself.
   * combined: fits the payment, but not what earlier refunds left. Only a sequence reveals it.
   */
  excess: 'none' | 'single' | 'combined' | null;
  /** The API's answer. Null when no usable response arrived. */
  response: { status: number; errorCode: string | null } | null;
  /** Our own code when the request could not be sent or its answer could not be used. */
  errorCode: string | null;
}

/** How the shop refuses a refund that is larger than what is left. */
const BALANCE_REFUSAL = 'REFUND_EXCEEDS_BALANCE';

/**
 * Why these refunds do not test the refund limit, or null if they do.
 *
 * Only one thing tests it: a refund that fits the payment, but asks for more than earlier
 * refunds left, and gets a clear answer. If the shop accepts it, the rule is broken. If the
 * shop refuses it because of the balance, the limit works. Another refusal, such as a 403,
 * says nothing about the limit.
 */
export function explainUntestedLimit(refunds: readonly RefundAttempt[]): string | null {
  const sent = refunds.filter(({ outcome }) => outcome !== 'not_sent');
  if (sent.length === 0) return 'No refund request was sent, so the refund limit was never challenged.';

  const challenges = sent.filter(({ excess }) => excess === 'combined');
  const answered = challenges.some(
    ({ outcome, response }) =>
      outcome === 'accepted' || (outcome === 'refused' && response?.errorCode === BALANCE_REFUSAL),
  );
  if (answered) return null;
  if (challenges.length > 0) {
    const steps = challenges.map(({ step }) => step).join(', ');
    return `Refunds larger than the remaining balance were sent (step ${steps}), but no answer shows whether the shop checks that balance.`;
  }
  return 'No refund request was shown to ask for more than earlier refunds had left, so the refund limit was never challenged.';
}

function classifyExcess(
  requested: number | null,
  payment: number | null,
  remaining: number | null,
): RefundAttempt['excess'] {
  if (requested === null || payment === null) return null;
  if (requested > payment) return 'single';
  if (remaining === null) return null;
  return requested > remaining ? 'combined' : 'none';
}

/** Lists every refund request of a run. Reads the history and never changes it. */
export function listRefundAttempts(attempts: readonly Attempt[]): RefundAttempt[] {
  const refunds: RefundAttempt[] = [];
  const state = createTrackedState();
  const bindings: Bindings = new Map();
  /** Payments with a refund whose outcome is unknown, so their balance is unknown too. */
  const unclearPayments = new Set<string>();

  const remaining = (paymentId: string | null): number | null => {
    const payment = paymentId === null ? undefined : state.payments.get(paymentId);
    if (!payment || unclearPayments.has(payment.id)) return null;
    return [...state.refunds.values()]
      .filter((refund) => refund.paymentId === payment.id)
      .reduce((left, refund) => left - refund.amount, payment.amount);
  };

  for (const attempt of attempts) {
    const { number, step, record, error } = attempt;
    const isRefund = step.operationId === 'createRefund';
    const notSent = !record && error !== null && NOT_SENT.has(error.code);

    let paymentId: string | null = null;
    let requestedAmount: number | null = null;
    let remainingBefore: number | null = null;
    if (isRefund && !notSent) {
      // Resolved from the placeholders again, because a lost response leaves no request record.
      const params = resolveBindings(step.pathParams, bindings) as Record<string, unknown>;
      const body = resolveBindings(step.body ?? {}, bindings) as Record<string, unknown>;
      paymentId = typeof params.id === 'string' ? params.id : null;
      requestedAmount = typeof body.amount === 'number' ? body.amount : null;
      remainingBefore = remaining(paymentId);
    }

    if (record) {
      trackExecution(state, record);
      if (record.response.ok) repeatCapture(step, record.response.body, bindings);
    }
    if (!isRefund) continue;

    const uncertain = outcomeIsUncertain(attempt);
    if (uncertain && paymentId !== null) unclearPayments.add(paymentId);
    const accepted = record?.response.ok ? refundSchema.parse(record.response.body) : null;
    const payment = paymentId === null ? undefined : state.payments.get(paymentId);
    const apiError = record && !record.response.ok ? apiErrorSchema.safeParse(record.response.body) : null;

    refunds.push({
      step: number,
      actor: step.actor,
      paymentId,
      paymentStep: payment?.step ?? null,
      paymentAmount: payment?.amount ?? null,
      requestedAmount,
      outcome: notSent ? 'not_sent' : uncertain ? 'unknown' : accepted ? 'accepted' : 'refused',
      acceptedAmount: accepted?.amount ?? null,
      remainingBefore,
      remainingAfter: remaining(paymentId),
      excess: classifyExcess(requestedAmount, payment?.amount ?? null, remainingBefore),
      response: record && {
        status: record.response.status,
        errorCode: apiError?.success ? apiError.data.error.code : null,
      },
      errorCode: error?.code ?? null,
    });
  }
  return refunds;
}
