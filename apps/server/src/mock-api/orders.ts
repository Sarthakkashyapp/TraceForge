import type { MockUser } from '../contracts/shop-api.js';
import { ShopError } from './shop-error.js';
import { newId, type ShopState, type StoredOrder } from './shop-state.js';

export function createOrder(
  state: ShopState,
  user: MockUser,
  input: { productId: string; quantity: number },
): StoredOrder {
  const product = state.products.get(input.productId);
  if (!product) throw new ShopError(404, 'PRODUCT_NOT_FOUND', 'Product not found.');
  if (product.stock < input.quantity) {
    throw new ShopError(409, 'INSUFFICIENT_STOCK', 'Not enough stock for this order.');
  }

  product.stock -= input.quantity;
  const order: StoredOrder = {
    id: newId('ord'),
    ownerId: user,
    productId: product.id,
    quantity: input.quantity,
    total: product.price * input.quantity,
    status: 'created',
  };
  state.orders.set(order.id, order);
  return order;
}

/** Finds an order and checks that the caller owns it. */
export function getOwnedOrder(state: ShopState, user: MockUser, orderId: string): StoredOrder {
  const order = state.orders.get(orderId);
  if (!order) throw new ShopError(404, 'ORDER_NOT_FOUND', 'Order not found.');
  if (order.ownerId !== user) {
    throw new ShopError(403, 'FORBIDDEN', 'This order belongs to another user.');
  }
  return order;
}
