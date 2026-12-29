import type { RunEvidence } from '../engine/investigation.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import type { ApprovalRecord } from '../policy/approval-gate.js';
import type { RunReport } from '../report/run-report.js';
import { TRANSACTION } from './database.js';
import type { FinishedRun, NewRun, RunEvent, RunStore, RunSummary, StoredEvent, StoredRun } from './run-store.js';

type Transaction = Prisma.TransactionClient;

/** Exactly what JSON keeps, as in the memory store. */
const json = (value: object) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;

/** Keeps runs in PostgreSQL. The rules are those of RunStore; the same tests check both stores. */
export class PrismaRunStore implements RunStore {
  readonly #database: PrismaClient;

  constructor(database: PrismaClient) {
    this.#database = database;
  }

  async createRun({ id, ownerId, bugs, createdAt }: NewRun): Promise<void> {
    await this.#database.$transaction([
      this.#database.user.createMany({ data: { id: ownerId }, skipDuplicates: true }),
      this.#database.run.create({ data: { id, ownerId, bugs: json(bugs), createdAt: new Date(createdAt) } }),
    ]);
  }

  async addEvent(...[runId, event, changes = {}]: Parameters<RunStore['addEvent']>): Promise<void> {
    const { status, approval } = changes;
    await this.#database.$transaction(async (transaction) => {
      await appendEvent(transaction, runId, event, status ? { status } : {});
      if (!approval) return;
      const decided = await transaction.approval.count({ where: { runId, status: { not: 'pending' } } });
      if (decided > 0) throw new Error('This approval is already decided.');
      const data = { status: approval.status, record: json(approval) };
      await transaction.approval.upsert({ where: { runId }, create: { runId, ...data }, update: data });
    }, TRANSACTION);
  }

  async finishRun(runId: string, { status, errorCode, report, evidence, lastEvent }: FinishedRun): Promise<void> {
    await this.#database.$transaction(async (transaction) => {
      const outcome = report?.outcome ?? null;
      await appendEvent(transaction, runId, lastEvent, {
        status,
        errorCode,
        outcome,
        finishedAt: new Date(lastEvent.at),
      });
      if (report) await transaction.runReport.create({ data: { runId, report: json(report) } });
      if (evidence) await transaction.runEvidence.create({ data: { runId, evidence: json(evidence) } });
    }, TRANSACTION);
  }

  async getRun(runId: string): Promise<StoredRun | null> {
    const run = await this.#database.run.findUnique({
      where: { id: runId },
      include: { approval: true, report: true },
    });
    if (!run) return null;
    return {
      id: run.id,
      ownerId: run.ownerId,
      bugs: run.bugs as unknown as StoredRun['bugs'],
      createdAt: run.createdAt.toISOString(),
      status: run.status,
      finishedAt: run.finishedAt?.toISOString() ?? null,
      errorCode: run.errorCode,
      approval: (run.approval?.record ?? null) as ApprovalRecord | null,
      report: (run.report?.report ?? null) as RunReport | null,
    };
  }

  async listRuns(limit: number): Promise<RunSummary[]> {
    const runs = await this.#database.run.findMany({ orderBy: { sequence: 'desc' }, take: limit });
    return runs.map(({ id, bugs, createdAt, status, finishedAt, outcome }) => ({
      id,
      bugs: bugs as unknown as RunSummary['bugs'],
      createdAt: createdAt.toISOString(),
      status,
      finishedAt: finishedAt?.toISOString() ?? null,
      outcome: outcome as RunSummary['outcome'],
    }));
  }

  async listEvents(runId: string, afterNumber = 0): Promise<StoredEvent[]> {
    const events = await this.#database.runEvent.findMany({
      where: { runId, number: { gt: afterNumber } },
      orderBy: { number: 'asc' },
    });
    return events.map(({ number, at, event }) => ({
      number,
      at: at.toISOString(),
      event: event as unknown as RunEvent,
    }));
  }

  async getEvidence(runId: string): Promise<RunEvidence | null> {
    const row = await this.#database.runEvidence.findUnique({ where: { runId } });
    return (row?.evidence ?? null) as RunEvidence | null;
  }

  /**
   * Call once at startup. A run lives in the memory of the backend, so runs that a stopped
   * backend left unfinished can never go on. They end as failed, and an open plan can no longer
   * be approved. Returns how many there were.
   */
  async interruptUnfinishedRuns(): Promise<number> {
    const unfinished = await this.#database.run.findMany({ where: { finishedAt: null }, select: { id: true } });
    for (const { id } of unfinished) {
      await this.#database.$transaction(async (transaction) => {
        const now = new Date();
        const { count } = await transaction.run.updateMany({
          where: { id, finishedAt: null },
          data: { status: 'failed', errorCode: 'RUN_INTERRUPTED', finishedAt: now, lastEventNumber: { increment: 1 } },
        });
        if (count === 0) return;
        const { lastEventNumber: number } = await transaction.run.findUniqueOrThrow({ where: { id } });
        const event: RunEvent = { type: 'run_finished', status: 'failed', outcome: null };
        await transaction.runEvent.create({ data: { runId: id, number, at: now, event } });

        const approval = await transaction.approval.findUnique({ where: { runId: id } });
        if (approval?.status !== 'pending') return;
        const open = approval.record as unknown as ApprovalRecord;
        const record: ApprovalRecord = { ...open, status: 'cancelled', decidedAt: now.toISOString() };
        await transaction.approval.update({
          where: { runId: id },
          data: { status: 'cancelled', record: json(record) },
        });
      }, TRANSACTION);
    }
    return unfinished.length;
  }
}

/**
 * Adds an event and changes the run, but only if the run is open and the event is next. The
 * condition and the change are one statement, so two writers cannot both pass it.
 */
async function appendEvent(
  transaction: Transaction,
  runId: string,
  { number, at, event }: StoredEvent,
  changes: Prisma.RunUpdateManyMutationInput,
): Promise<void> {
  const { count } = await transaction.run.updateMany({
    where: { id: runId, finishedAt: null, lastEventNumber: { lt: number } },
    data: { ...changes, lastEventNumber: number },
  });
  if (count === 0) throw new Error('This run is missing or finished, or the event is out of order.');
  await transaction.runEvent.create({ data: { runId, number, at: new Date(at), event: json(event) } });
}
