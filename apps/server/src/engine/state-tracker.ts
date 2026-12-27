import {
  orderSchema,
  paymentSchema,
  refundSchema,
  type MockUser,
  type Order,
  type Payment,
  type Refund,
} from '../contracts/shop-api.js';
import type { ExecutionRecord } from './executor.js';

/** What TraceForge knows from successful responses, with the step that proved it. */
export interface TrackedState {
  orders: Map<string, Order & { step: number; createdBy: MockUser }>;
  payments: Map<string, Payment & { step: number }>;
  refunds: Map<string, Refund & { step: number }>;
}

export function createTrackedState(): TrackedState {
  return { orders: new Map(), payments: new Map(), refunds: new Map() };
}

/**
 * Updates the state from one response.
 * Entries are keyed by ID, so seeing the same refund twice never counts it twice.
 */
export function trackExecution(state: TrackedState, record: ExecutionRecord): void {
  if (!record.response.ok) return;
  const { step, actor } = record;

  switch (record.operationId) {
    case 'createOrder': {
      const order = orderSchema.parse(record.response.body);
      state.orders.set(order.id, { ...order, step, createdBy: actor });
      break;
    }
    case 'createPayment': {
      const payment = paymentSchema.parse(record.response.body);
      state.payments.set(payment.id, { ...payment, step });
      break;
    }
    case 'createRefund': {
      const refund = refundSchema.parse(record.response.body);
      if (!state.refunds.has(refund.id)) state.refunds.set(refund.id, { ...refund, step });
      break;
    }
    case 'listProducts':
    case 'getOrder':
    case 'getPayment':
      break;
  }
}
