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

export const createOrderBodySchema = z.strictObject({
  productId: z.string().min(1),
  quantity: z.number().int().min(1).max(100),
});
export const amountBodySchema = z.strictObject({ amount: money });

export interface Operation {
  summary: string;
  method: 'GET' | 'POST';
  path: string;
  changesState: boolean;
  bodySchema?: z.ZodType;
  successStatus: number;
  successSchema: z.ZodType;
  errorStatuses: readonly number[];
}

/** The only requests the engine can make. Callers choose an ID, never a URL. */
export const operations = {
  listProducts: {
    summary: 'List products and their stock',
    method: 'GET',
    path: '/products',
    changesState: false,
    successStatus: 200,
    successSchema: z.array(productSchema),
    errorStatuses: [],
  },
  createOrder: {
    summary: 'Create an order',
    method: 'POST',
    path: '/orders',
    changesState: true,
    bodySchema: createOrderBodySchema,
    successStatus: 201,
    successSchema: orderSchema,
    errorStatuses: [400, 401, 404, 409],
  },
  getOrder: {
    summary: 'Read an order',
    method: 'GET',
    path: '/orders/{id}',
    changesState: false,
    successStatus: 200,
    successSchema: orderSchema,
    errorStatuses: [401, 403, 404],
  },
  createPayment: {
    summary: 'Pay for an order',
    method: 'POST',
    path: '/orders/{id}/payments',
    changesState: true,
    bodySchema: amountBodySchema,
    successStatus: 201,
    successSchema: paymentSchema,
    errorStatuses: [400, 401, 403, 404, 409, 422],
  },
  getPayment: {
    summary: 'Read a payment and its refunds',
    method: 'GET',
    path: '/payments/{id}',
    changesState: false,
    successStatus: 200,
    successSchema: paymentDetailsSchema,
    errorStatuses: [401, 403, 404],
  },
  createRefund: {
    summary: 'Refund all or part of a payment',
    method: 'POST',
    path: '/payments/{id}/refunds',
    changesState: true,
    bodySchema: amountBodySchema,
    successStatus: 201,
    successSchema: refundSchema,
    errorStatuses: [400, 401, 403, 404, 409],
  },
} as const satisfies Record<string, Operation>;

export type OperationId = keyof typeof operations;
export const operationIdSchema = z.enum(
  Object.keys(operations) as [OperationId, ...OperationId[]],
);
