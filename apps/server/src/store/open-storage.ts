import { openDatabase } from './database.js';
import { InMemoryRunStore } from './in-memory-run-store.js';
import { PrismaRunStore } from './prisma-run-store.js';
import { PrismaUsageLedger } from './prisma-usage-ledger.js';
import type { RunStore } from './run-store.js';
import { InMemoryUsageLedger, type UsageLedger } from './usage-ledger.js';

/**
 * Opens the database, or memory if there is no address. Rejects if the database does not
 * answer: the backend must not start and quietly forget everything.
 */
export async function openStorage(url: string | undefined): Promise<{ store: RunStore; ledger: UsageLedger }> {
  if (!url) {
    console.warn('DATABASE_URL is not set. Runs and limits are kept in memory and lost at a restart.');
    return { store: new InMemoryRunStore(), ledger: new InMemoryUsageLedger() };
  }
  const database = openDatabase(url);
  const store = new PrismaRunStore(database);
  const interrupted = await store.interruptUnfinishedRuns();
  if (interrupted > 0) console.log(`Marked ${interrupted} unfinished runs as interrupted.`);
  return { store, ledger: new PrismaUsageLedger(database) };
}
