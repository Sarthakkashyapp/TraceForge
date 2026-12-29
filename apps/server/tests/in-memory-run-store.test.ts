import { expect, it } from 'vitest';
import { InMemoryRunStore } from '../src/store/in-memory-run-store.js';
import { testRunStore } from './run-store-contract.js';

testRunStore('InMemoryRunStore', async () => new InMemoryRunStore());

it('removes the oldest finished runs when it is full, but never an active one', async () => {
  const store = new InMemoryRunStore(2);
  const at = new Date().toISOString();
  const create = (id: string) => store.createRun({ id, ownerId: 'user_1', bugs: { duplicateRefund: false }, createdAt: at });
  const finish = (id: string) =>
    store.finishRun(id, {
      status: 'cancelled',
      errorCode: null,
      report: null,
      evidence: null,
      lastEvent: { number: 1, at, event: { type: 'run_finished', status: 'cancelled', outcome: null } },
    });
  const ids = async () => (await store.listRuns(10)).map(({ id }) => id);
  await create('active');
  await create('old');
  await finish('old');
  await create('new');
  expect(await ids()).toEqual(['new', 'active']);
  await create('newer');
  expect(await ids()).toEqual(['newer', 'new', 'active']);
});
