import type { MockUser, Payment, PaymentDetails, Refund } from '../contracts/shop-api.js';
import { getOwnedOrder } from './orders.js';
import { ShopError } from './shop-error.js';
import { newId, type ShopState } from './shop-state.js';

export function createPayment(
  state: ShopState,
  user: MockUser,
  orderId: string,
  amount: number,
): Payment {
  const order = getOwnedOrder(state, user, orderId);
  if (order.status === 'paid') {
    throw new ShopError(409, 'ORDER_ALREADY_PAID', 'This order has already been paid.');
  }
  if (amount !== order.total) {
    throw new ShopError(422, 'AMOUNT_MISMATCH', 'Payment must equal the order total.');
  }

  const payment: Payment = { id: newId('pay'), orderId, amount, status: 'succeeded' };
  state.payments.set(payment.id, payment);
  order.status = 'paid';
  return payment;
}

/** A payment inherits its owner from the order it belongs to. */
export function getOwnedPayment(state: ShopState, user: MockUser, paymentId: string): Payment {
  const payment = state.payments.get(paymentId);
  if (!payment) throw new ShopError(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
  getOwnedOrder(state, user, payment.orderId);
  return payment;
}

export function getRefundsForPayment(state: ShopState, paymentId: string): Refund[] {
  return [...state.refunds.values()].filter((refund) => refund.paymentId === paymentId);
}

export function getPaymentDetails(
  state: ShopState,
  user: MockUser,
  paymentId: string,
): PaymentDetails {
  const payment = getOwnedPayment(state, user, paymentId);
  return { ...payment, refunds: getRefundsForPayment(state, paymentId) };
}
