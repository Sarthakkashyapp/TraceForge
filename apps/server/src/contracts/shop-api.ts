/**
 * The shop API's public contract: what any outside client is allowed to know.
 *
 * The mock shop implements it and the testing engine reads it. Nothing here may
 * mention seeded bugs, because the agent will eventually see this information.
 */
import { z } from 'zod';

// Money is stored as whole rupees, so totals are exact integer arithmetic.
const money = z.number().int().positive();

export const mockUserSchema = z.enum(['userA', 'userB']);
export type MockUser = z.infer<typeof mockUserSchema>;

export const productSchema = z.object({
  id: z.string(),
  name: z.string(),
  price: money,
  stock: z.number().int().nonnegative(),
});
export type Product = z.infer<typeof productSchema>;

export const orderSchema = z.object({
  id: z.string(),
  productId: z.string(),
  quantity: z.number().int().positive(),
  total: money,
  status: z.enum(['created', 'paid']),
});
export type Order = z.infer<typeof orderSchema>;

export const refundSchema = z.object({
  id: z.string(),
  paymentId: z.string(),
  amount: money,
  status: z.literal('succeeded'),
});
export type Refund = z.infer<typeof refundSchema>;

export const paymentSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  amount: money,
  status: z.literal('succeeded'),
});
export type Payment = z.infer<typeof paymentSchema>;

export const paymentDetailsSchema = paymentSchema.extend({
  refunds: z.array(refundSchema),
});
export type PaymentDetails = z.infer<typeof paymentDetailsSchema>;

export const apiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

export interface Operation {
  method: 'GET' | 'POST';
  path: string;
  changesState: boolean;
  successSchema: z.ZodType;
}

/** The only requests the engine can make. Callers choose an ID, never a URL. */
export const operations = {
  listProducts: {
    method: 'GET',
    path: '/products',
    changesState: false,
    successSchema: z.array(productSchema),
  },
  createOrder: {
    method: 'POST',
    path: '/orders',
    changesState: true,
    successSchema: orderSchema,
  },
  getOrder: {
    method: 'GET',
    path: '/orders/{id}',
    changesState: false,
    successSchema: orderSchema,
  },
  createPayment: {
    method: 'POST',
    path: '/orders/{id}/payments',
    changesState: true,
    successSchema: paymentSchema,
  },
  getPayment: {
    method: 'GET',
    path: '/payments/{id}',
    changesState: false,
    successSchema: paymentDetailsSchema,
  },
  createRefund: {
    method: 'POST',
    path: '/payments/{id}/refunds',
    changesState: true,
    successSchema: refundSchema,
  },
} as const satisfies Record<string, Operation>;

export type OperationId = keyof typeof operations;
export const operationIdSchema = z.enum(
  Object.keys(operations) as [OperationId, ...OperationId[]],
);
