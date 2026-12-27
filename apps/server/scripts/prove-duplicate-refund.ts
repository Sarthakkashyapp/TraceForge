/** Shows the complete proof without AI. Use --bug-off or --json to change the output. */
import { parseArgs } from 'node:util';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { proveFailure } from '../src/engine/proof.js';
import type { WorkflowStepInput } from '../src/engine/workflow.js';
import { startSandbox } from '../src/mock-api/sandbox.js';

const { values } = parseArgs({
  options: {
    'bug-off': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  },
});

const order = { id: '$order.id' };
const payment = { id: '$payment.id' };
const amount = { amount: 1000 };
const steps: WorkflowStepInput[] = [
  { operationId: 'listProducts', actor: 'userA' },
  {
    operationId: 'createOrder',
    actor: 'userA',
    body: { productId: 'prod_keyboard', quantity: 1 },
    capture: { '$order.id': 'response.id' },
  },
  {
    operationId: 'createPayment',
    actor: 'userA',
    pathParams: order,
    body: amount,
    capture: { '$payment.id': 'response.id' },
  },
  { operationId: 'getOrder', actor: 'userA', pathParams: order },
  { operationId: 'createRefund', actor: 'userA', pathParams: payment, body: amount },
  { operationId: 'getPayment', actor: 'userA', pathParams: payment },
  { operationId: 'createRefund', actor: 'userA', pathParams: payment, body: amount },
];

const proof = await proveFailure({
  steps,
  rule: REFUND_WITHIN_PAYMENT,
  startSandbox: () => startSandbox({ duplicateRefund: !values['bug-off'] }),
});

if (values.json) {
  console.log(JSON.stringify(proof, null, 2));
} else {
  const names = (list: WorkflowStepInput[]) => list.map((step) => step.operationId).join(' -> ');
  console.log(`Status:   ${proof.status}`);
  console.log(`Original: ${names(proof.originalSteps)}`);
  if (proof.minimization) {
    console.log(`Minimal:  ${names(proof.minimization.steps)} (${proof.minimization.status})`);
    const { reproduced, required } = proof.verification;
    console.log(`Verified: ${reproduced}/${required} final replays reproduced the violation`);
  }
  for (const replay of proof.replays.filter((item) => item.purpose === 'verify')) {
    const result = replay.violation?.result;
    const amounts =
      result?.status === 'violated'
        ? result.violations.map((v) => `refunded ${v.actual} of ${v.limit}`).join(', ')
        : replay.reason;
    console.log(`  ${replay.sandboxId}  ${replay.bindings['$payment.id']}  ${amounts}`);
  }
  console.log(`Replays used: ${proof.replays.length}`);
}
