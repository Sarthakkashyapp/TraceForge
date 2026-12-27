import express, { type ErrorRequestHandler, type Express, type Request } from 'express';
import { z } from 'zod';
import { mockUserSchema, type ApiError, type MockUser, type Order } from '../contracts/shop-api.js';
import { createOrder, getOwnedOrder } from './orders.js';
import { createPayment, getPaymentDetails } from './payments.js';
import { createRefund } from './refunds.js';
import { ShopError } from './shop-error.js';
import type { ShopState, StoredOrder } from './shop-state.js';

const createOrderBody = z.strictObject({
  productId: z.string().min(1),
  quantity: z.number().int().min(1).max(100),
});
const amountBody = z.strictObject({ amount: z.number().int().positive() });

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const details = result.error.issues
    .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
    .join('; ');
  throw new ShopError(400, 'INVALID_REQUEST', details);
}

/** Test identity only. This header is not real authentication. */
function requireUser(req: Request): MockUser {
  const result = mockUserSchema.safeParse(req.header('X-Mock-User'));
  if (!result.success) {
    throw new ShopError(401, 'UNKNOWN_USER', 'A valid X-Mock-User header is required.');
  }
  return result.data;
}

function toPublicOrder({ ownerId: _ownerId, ...order }: StoredOrder): Order {
  return order;
}

const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
  let status = 500;
  let body: ApiError = { error: { code: 'INTERNAL_ERROR', message: 'Unexpected shop error.' } };
  if (error instanceof ShopError) {
    status = error.status;
    body = { error: { code: error.code, message: error.message } };
  } else if (error?.type === 'entity.parse.failed') {
    status = 400;
    body = { error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.' } };
  } else if (error?.type === 'entity.too.large') {
    status = 413;
    body = { error: { code: 'BODY_TOO_LARGE', message: 'Request body is too large.' } };
  } else {
    console.error('Mock shop error:', error);
  }
  res.status(status).json(body);
};

/** Builds one shop API around one private state. */
export function createMockApi(state: ShopState): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  app.get('/products', (_req, res) => {
    res.json([...state.products.values()]);
  });

  app.post('/orders', (req, res) => {
    const user = requireUser(req);
    const order = createOrder(state, user, parseBody(createOrderBody, req.body));
    res.status(201).json(toPublicOrder(order));
  });

  app.get('/orders/:id', (req, res) => {
    res.json(toPublicOrder(getOwnedOrder(state, requireUser(req), req.params.id)));
  });

  app.post('/orders/:id/payments', (req, res) => {
    const user = requireUser(req);
    const { amount } = parseBody(amountBody, req.body);
    res.status(201).json(createPayment(state, user, req.params.id, amount));
  });

  app.get('/payments/:id', (req, res) => {
    res.json(getPaymentDetails(state, requireUser(req), req.params.id));
  });

  app.post('/payments/:id/refunds', (req, res) => {
    const user = requireUser(req);
    const { amount } = parseBody(amountBody, req.body);
    res.status(201).json(createRefund(state, user, req.params.id, amount));
  });

  app.use((_req, _res, next) => next(new ShopError(404, 'NOT_FOUND', 'Route not found.')));
  app.use(handleError);
  return app;
}
