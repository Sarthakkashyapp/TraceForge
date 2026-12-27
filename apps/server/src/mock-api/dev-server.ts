/** Runs the shop for manual testing, for example with Postman. */
import { parseArgs } from 'node:util';
import { startSandbox } from './sandbox.js';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4001' },
    'duplicate-refund-bug': { type: 'boolean', default: false },
  },
});

const sandbox = await startSandbox(
  { duplicateRefund: values['duplicate-refund-bug'] },
  Number(values.port),
);
console.log(`Mock shop: ${sandbox.baseUrl}`);
console.log(`Duplicate refund bug: ${values['duplicate-refund-bug'] ? 'ON' : 'OFF'}`);
