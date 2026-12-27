import type { MockUser, Refund } from '../contracts/shop-api.js';
import { getOwnedPayment, getRefundsForPayment } from './payments.js';
import { ShopError } from './shop-error.js';
import { newId, type ShopState } from './shop-state.js';

export function createRefund(
  state: ShopState,
  user: MockUser,
  paymentId: string,
  amount: number,
): Refund {
  const payment = getOwnedPayment(state, user, paymentId);
  const alreadyRefunded = getRefundsForPayment(state, paymentId).reduce(
    (total, refund) => total + refund.amount,
    0,
  );

  // SEEDED BUG: compares with the original payment and forgets earlier refunds.
  // One oversized refund is still rejected, so only a sequence reveals the mistake.
  const refundable = state.bugs.duplicateRefund
    ? payment.amount
    : payment.amount - alreadyRefunded;

  if (amount > refundable) {
    throw new ShopError(
      409,
      'REFUND_EXCEEDS_BALANCE',
      'Refund is larger than the amount available to refund.',
    );
  }

  const refund: Refund = { id: newId('ref'), paymentId, amount, status: 'succeeded' };
  state.refunds.set(refund.id, refund);
  return refund;
}
