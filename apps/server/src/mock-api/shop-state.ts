import { randomUUID } from 'node:crypto';
import type { MockUser, Order, Payment, Product, Refund } from '../contracts/shop-api.js';

/** Hidden scenario settings. They must never appear in a response. */
export interface SeededBugs {
  duplicateRefund: boolean;
}

export const NO_BUGS: SeededBugs = { duplicateRefund: false };

/** The owner is internal: the API does not reveal it. */
export interface StoredOrder extends Order {
  ownerId: MockUser;
}

/** All data for one sandbox. Nothing is shared between two states. */
export interface ShopState {
  products: Map<string, Product>;
  orders: Map<string, StoredOrder>;
  payments: Map<string, Payment>;
  refunds: Map<string, Refund>;
  bugs: SeededBugs;
}

export function createShopState(bugs: SeededBugs): ShopState {
  const products: Product[] = [
    { id: 'prod_keyboard', name: 'Mechanical Keyboard', price: 1000, stock: 10 },
    { id: 'prod_mouse', name: 'Wireless Mouse', price: 500, stock: 20 },
  ];
  return {
    products: new Map(products.map((product) => [product.id, product])),
    orders: new Map(),
    payments: new Map(),
    refunds: new Map(),
    bugs: { ...bugs },
  };
}

export function newId(prefix: 'ord' | 'pay' | 'ref'): string {
  return `${prefix}_${randomUUID()}`;
}
