import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { onTestFinished } from 'vitest';
import type { WorkflowStepInput } from '../src/engine/workflow.js';
import { startSandbox } from '../src/mock-api/sandbox.js';

/** Starts a shop that closes automatically when the test ends. */
export async function useSandbox(duplicateRefund = false): Promise<string> {
  const sandbox = await startSandbox({ duplicateRefund });
  onTestFinished(() => sandbox.close());
  return sandbox.baseUrl;
}

/** Starts a deliberately badly behaved API. */
export async function useFakeApi(handler: RequestListener): Promise<string> {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export const createOrder: WorkflowStepInput = {
  operationId: 'createOrder',
  actor: 'userA',
  body: { productId: 'prod_keyboard', quantity: 1 },
  capture: { '$order.id': 'response.id' },
};
export const payOrder: WorkflowStepInput = {
  operationId: 'createPayment',
  actor: 'userA',
  pathParams: { id: '$order.id' },
  body: { amount: 1000 },
  capture: { '$payment.id': 'response.id' },
};
export const listProducts: WorkflowStepInput = { operationId: 'listProducts', actor: 'userA' };
export const readOrder: WorkflowStepInput = {
  operationId: 'getOrder',
  actor: 'userA',
  pathParams: { id: '$order.id' },
};
export const readPayment: WorkflowStepInput = {
  operationId: 'getPayment',
  actor: 'userA',
  pathParams: { id: '$payment.id' },
};
export const refund = (amount: number): WorkflowStepInput => ({
  operationId: 'createRefund',
  actor: 'userA',
  pathParams: { id: '$payment.id' },
  body: { amount },
});
