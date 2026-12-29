import { describe, expect, it } from 'vitest';
import type { RunEvidence } from '../src/engine/investigation.js';
import type { ApprovalRecord } from '../src/policy/approval-gate.js';
import type { RunReport } from '../src/report/run-report.js';
import type { FinishedRun, NewRun, RunEvent, RunStore, StoredEvent } from '../src/store/run-store.js';
import { validPlan } from './approved-run.js';

const at = '2026-12-29T10:00:00.000Z';
const newRun = (id: string): NewRun => ({
  id,
  ownerId: 'user_1',
  bugs: { duplicateRefund: true },
  createdAt: at,
});
const entry = (number: number, event: RunEvent = { type: 'fallback_proof', ruleId: 'r' }): StoredEvent => ({
  number,
  at,
  event,
});
const approval = (status: ApprovalRecord['status']): ApprovalRecord => ({
  approvalId: 'apr_1',
  runId: 'run_1',
  fingerprint: 'abc',
  plan: validPlan,
  scope: { rules: [], actors: ['userA'], operations: [], limits: {} as never },
  requestedAt: at,
  expiresAt: at,
  status,
  decidedAt: status === 'pending' ? null : at,
});
const finished = (number: number): FinishedRun => ({
  status: 'completed',
  errorCode: null,
  // The store never looks inside, so a few fields are enough.
  report: { outcome: 'bug_verified', summary: 'Refunds of ₹2,000' } as RunReport,
  evidence: { attempts: [], replays: [], proofs: [] } satisfies RunEvidence,
  lastEvent: entry(number, { type: 'run_finished', status: 'completed', outcome: 'bug_verified' }),
});

/** What every RunStore must do. A database adapter runs exactly these tests too. */
export function testRunStore(name: string, open: () => Promise<RunStore>): void {
  describe(`${name} keeps the RunStore contract`, () => {
    it('keeps a run from start to finish', async () => {
      const store = await open();
      await store.createRun(newRun('run_1'));
      expect(await store.getRun('run_1')).toEqual({
        ...newRun('run_1'),
        status: 'planning',
        finishedAt: null,
        errorCode: null,
        approval: null,
        report: null,
      });

      await store.addEvent('run_1', entry(1), { status: 'waiting_for_approval', approval: approval('pending') });
      expect(await store.getRun('run_1')).toMatchObject({
        status: 'waiting_for_approval',
        approval: approval('pending'),
      });
      await store.addEvent('run_1', entry(2), { status: 'running', approval: approval('approved') });
      await store.addEvent('run_1', entry(3));
      expect(await store.getRun('run_1')).toMatchObject({ status: 'running', approval: approval('approved') });
      expect(await store.getEvidence('run_1')).toBeNull();

      await store.finishRun('run_1', finished(4));
      expect(await store.getRun('run_1')).toEqual({
        ...newRun('run_1'),
        status: 'completed',
        finishedAt: at,
        errorCode: null,
        approval: approval('approved'),
        report: finished(4).report,
      });
      expect(await store.getEvidence('run_1')).toEqual(finished(4).evidence);
      expect(await store.listEvents('run_1')).toEqual([entry(1), entry(2), entry(3), finished(4).lastEvent]);
    });

    it('gives a reconnecting reader only the events it missed', async () => {
      const store = await open();
      await store.createRun(newRun('run_1'));
      for (const number of [1, 2, 3]) await store.addEvent('run_1', entry(number));
      expect((await store.listEvents('run_1', 1)).map(({ number }) => number)).toEqual([2, 3]);
      expect(await store.listEvents('run_1', 3)).toEqual([]);
    });

    it('lists the newest runs first, without their details', async () => {
      const store = await open();
      for (const id of ['run_1', 'run_2', 'run_3']) await store.createRun(newRun(id));
      await store.finishRun('run_2', finished(1));
      const runs = await store.listRuns(2);
      expect(runs.map(({ id, outcome }) => [id, outcome])).toEqual([
        ['run_3', null],
        ['run_2', 'bug_verified'],
      ]);
      // Exactly these fields: the owner is not part of the list.
      expect(runs[1]).toEqual({
        id: 'run_2',
        bugs: { duplicateRefund: true },
        createdAt: at,
        status: 'completed',
        finishedAt: at,
        outcome: 'bug_verified',
      });
    });

    it('answers null or nothing for an unknown run, and refuses to write to it', async () => {
      const store = await open();
      expect(await store.getRun('nope')).toBeNull();
      expect(await store.getEvidence('nope')).toBeNull();
      expect(await store.listEvents('nope')).toEqual([]);
      await expect(store.addEvent('nope', entry(1))).rejects.toThrow();
      await expect(store.finishRun('nope', finished(1))).rejects.toThrow();
    });

    it.each(['approved', 'rejected', 'expired', 'cancelled'] as const)(
      'never changes an approval that is %s',
      async (status) => {
        const store = await open();
        await store.createRun(newRun('run_1'));
        await store.addEvent('run_1', entry(1), { approval: approval('pending') });
        await store.addEvent('run_1', entry(2), { approval: approval(status) });
        for (const next of ['approved', 'pending'] as const) {
          await expect(
            store.addEvent('run_1', entry(3), { status: 'running', approval: approval(next) }),
          ).rejects.toThrow();
        }
        // The refused write left nothing behind, not even its event or status.
        expect(await store.getRun('run_1')).toMatchObject({ status: 'planning', approval: { status } });
        expect(await store.listEvents('run_1')).toHaveLength(2);
      },
    );

    it('never changes a finished run', async () => {
      const store = await open();
      await store.createRun(newRun('run_1'));
      await store.finishRun('run_1', finished(1));
      const before = await store.getRun('run_1');
      await expect(store.addEvent('run_1', entry(2), { status: 'running' })).rejects.toThrow();
      await expect(store.finishRun('run_1', { ...finished(2), status: 'failed' })).rejects.toThrow();
      await expect(store.createRun(newRun('run_1'))).rejects.toThrow();
      expect(await store.getRun('run_1')).toEqual(before);
      expect(await store.listEvents('run_1')).toHaveLength(1);
    });

    it('refuses an event that is repeated or out of order', async () => {
      const store = await open();
      await store.createRun(newRun('run_1'));
      await store.addEvent('run_1', entry(2));
      for (const number of [1, 2]) await expect(store.addEvent('run_1', entry(number))).rejects.toThrow();
      expect(await store.listEvents('run_1')).toEqual([entry(2)]);
    });

    it('keeps copies, so later changes by a caller do not reach the history', async () => {
      const store = await open();
      const run = newRun('run_1');
      await store.createRun(run);
      const pending = approval('pending');
      await store.addEvent('run_1', entry(1), { approval: pending });
      run.bugs.duplicateRefund = false;
      pending.status = 'approved';
      (await store.getRun('run_1'))!.status = 'failed';
      (await store.listEvents('run_1'))[0]!.number = 99;
      expect(await store.getRun('run_1')).toMatchObject({
        status: 'planning',
        bugs: { duplicateRefund: true },
        approval: { status: 'pending' },
      });
      expect(await store.listEvents('run_1')).toEqual([entry(1)]);
    });
  });
}
