import { describe, expect, it } from 'vitest';
import type { Order, Payment, Product } from '../src/contracts/shop-api.js';
import { useSandbox } from './helpers.js';

async function call<T = unknown>(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  user: string | null = 'userA',
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(user === null ? {} : { 'X-Mock-User': user }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, body: (await response.json()) as T };
}

const errorCode = (code: string) => ({ error: { code } });
const keyboard = { productId: 'prod_keyboard', quantity: 1 };

async function createPaidOrder(baseUrl: string) {
  const { body: order } = await call<Order>(baseUrl, 'POST', '/orders', keyboard);
  const { body: payment } = await call<Payment>(baseUrl, 'POST', `/orders/${order.id}/payments`, {
    amount: order.total,
  });
  return { order, payment };
}

describe('orders', () => {
  it('creates an order and reduces stock', async () => {
    const url = await useSandbox();
    const created = await call<Order>(url, 'POST', '/orders', { ...keyboard, quantity: 2 });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ total: 2000, status: 'created' });

    const products = await call<Product[]>(url, 'GET', '/products');
    expect(products.body.find((product) => product.id === 'prod_keyboard')?.stock).toBe(8);
  });

  it('rejects unknown products and insufficient stock without changing stock', async () => {
    const url = await useSandbox();
    const unknown = await call(url, 'POST', '/orders', { productId: 'nope', quantity: 1 });
    expect(unknown).toMatchObject({ status: 404, body: errorCode('PRODUCT_NOT_FOUND') });

    const tooMany = await call(url, 'POST', '/orders', { ...keyboard, quantity: 11 });
    expect(tooMany).toMatchObject({ status: 409, body: errorCode('INSUFFICIENT_STOCK') });

    const products = await call<Product[]>(url, 'GET', '/products');
    expect(products.body[0]?.stock).toBe(10);
  });
});

describe('payments', () => {
  it('marks the order as paid and refuses a second payment', async () => {
    const url = await useSandbox();
    const { order } = await createPaidOrder(url);
    expect((await call(url, 'GET', `/orders/${order.id}`)).body).toMatchObject({ status: 'paid' });

    const again = await call(url, 'POST', `/orders/${order.id}/payments`, { amount: 1000 });
    expect(again).toMatchObject({ status: 409, body: errorCode('ORDER_ALREADY_PAID') });
  });

  it('requires the exact order total', async () => {
    const url = await useSandbox();
    const { body: order } = await call<Order>(url, 'POST', '/orders', keyboard);
    const wrong = await call(url, 'POST', `/orders/${order.id}/payments`, { amount: 999 });
    expect(wrong).toMatchObject({ status: 422, body: errorCode('AMOUNT_MISMATCH') });
  });
});

describe('refunds', () => {
  it('records a refund on the payment', async () => {
    const url = await useSandbox();
    const { payment } = await createPaidOrder(url);
    const refund = await call(url, 'POST', `/payments/${payment.id}/refunds`, { amount: 400 });
    expect(refund.status).toBe(201);
    expect((await call(url, 'GET', `/payments/${payment.id}`)).body).toMatchObject({
      amount: 1000,
      refunds: [{ amount: 400, paymentId: payment.id }],
    });
  });

  it.each([0, -5, 1.5, '1000'])('rejects the invalid amount %j', async (amount) => {
    const url = await useSandbox();
    const { payment } = await createPaidOrder(url);
    const refund = await call(url, 'POST', `/payments/${payment.id}/refunds`, { amount });
    expect(refund).toMatchObject({ status: 400, body: errorCode('INVALID_REQUEST') });
  });
});

describe('ownership', () => {
  it("prevents userB from using userA's order and payment", async () => {
    const url = await useSandbox();
    const { order, payment } = await createPaidOrder(url);
    const attempts = [
      await call(url, 'GET', `/orders/${order.id}`, undefined, 'userB'),
      await call(url, 'GET', `/payments/${payment.id}`, undefined, 'userB'),
      await call(url, 'POST', `/payments/${payment.id}/refunds`, { amount: 1000 }, 'userB'),
    ];
    for (const attempt of attempts) {
      expect(attempt).toMatchObject({ status: 403, body: errorCode('FORBIDDEN') });
    }
  });

  it.each([null, 'stranger'])('rejects the user %j', async (user) => {
    const result = await call(await useSandbox(), 'POST', '/orders', keyboard, user);
    expect(result).toMatchObject({ status: 401, body: errorCode('UNKNOWN_USER') });
  });
});

describe('sandbox', () => {
  it('shares no data between two sandboxes', async () => {
    const first = await useSandbox();
    const second = await useSandbox();
    const { order } = await createPaidOrder(first);
    expect((await call(second, 'GET', `/orders/${order.id}`)).status).toBe(404);
    expect((await call<Product[]>(second, 'GET', '/products')).body[0]?.stock).toBe(10);
  });

  it('never reveals bug settings or the internal owner', async () => {
    const url = await useSandbox(true);
    const { order, payment } = await createPaidOrder(url);
    const responses = [
      await call(url, 'GET', '/products'),
      await call(url, 'GET', `/orders/${order.id}`),
      await call(url, 'POST', `/payments/${payment.id}/refunds`, { amount: 5000 }),
      await call(url, 'GET', `/payments/${payment.id}`),
      await call(url, 'GET', '/bugs'),
    ];
    for (const { headers, body } of responses) {
      const visible = JSON.stringify([[...headers], body]);
      expect(visible).not.toMatch(/bug|seeded|duplicateRefund|ownerId/i);
    }
  });

  it('returns clear errors for invalid JSON', async () => {
    const response = await fetch(`${await useSandbox()}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Mock-User': 'userA' },
      body: '{bad',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject(errorCode('INVALID_JSON'));
  });
});
