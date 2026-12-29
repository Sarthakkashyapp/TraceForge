import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { TRANSACTION } from './database.js';
import {
  DAY_MS,
  refuseStart,
  type GeminiReservation,
  type StartRefusal,
  type StartRequest,
  type UsageLedger,
} from './usage-ledger.js';

/** Any fixed number works. Everything that counts must use the same one. */
const USAGE_LOCK = 7_301;

/** Counts in PostgreSQL, so the limits survive a restart and hold for several backends together. */
export class PrismaUsageLedger implements UsageLedger {
  readonly #database: PrismaClient;

  constructor(database: PrismaClient) {
    this.#database = database;
  }

  reserveStart(request: StartRequest): Promise<StartRefusal | null> {
    return this.#oneAtATime(async (transaction) => {
      const now = Date.now();
      const today = new Date(now - DAY_MS);
      const starts = await transaction.runStart.findMany({
        where: { startedAt: { gt: today } },
        orderBy: { startedAt: 'asc' },
      });
      const counted = starts.map(({ ownerId, startedAt }) => ({ ownerId, at: startedAt.getTime() }));
      const requests = await transaction.geminiRequest.count({ where: { reservedAt: { gt: today } } });
      const refusal = refuseStart(request, counted, requests, now);
      if (refusal) return refusal;
      const { ownerId } = request;
      await transaction.user.createMany({ data: { id: ownerId }, skipDuplicates: true });
      await transaction.runStart.create({ data: { ownerId, startedAt: new Date(now) } });
      return null;
    });
  }

  reserveGeminiRequest({ caller, maxPerCaller, maxPerDay }: GeminiReservation): Promise<boolean> {
    return this.#oneAtATime(async (transaction) => {
      const now = Date.now();
      const today = await transaction.geminiRequest.count({ where: { reservedAt: { gt: new Date(now - DAY_MS) } } });
      if (today >= maxPerDay) return false;
      if ((await transaction.geminiRequest.count({ where: { caller } })) >= maxPerCaller) return false;
      await transaction.geminiRequest.create({ data: { caller, reservedAt: new Date(now) } });
      return true;
    });
  }

  /**
   * Counting and then writing is only safe if nobody else counts in between. The lock belongs
   * to the transaction: PostgreSQL releases it at the end, also after an error or a lost
   * connection, and it works with Neon's connection pooling.
   */
  #oneAtATime<Result>(work: (transaction: Prisma.TransactionClient) => Promise<Result>): Promise<Result> {
    return this.#database.$transaction(async (transaction) => {
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock(${USAGE_LOCK}::bigint)`;
      return work(transaction);
    }, TRANSACTION);
  }
}
