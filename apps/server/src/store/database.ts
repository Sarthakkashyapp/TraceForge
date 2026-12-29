import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

/** Waits for a free connection, and for a sleeping Neon database to wake up. */
const CONNECT_TIMEOUT_MS = 15_000;

/** Several steps that are saved together or not at all. */
export const TRANSACTION = { maxWait: CONNECT_TIMEOUT_MS, timeout: 20_000 };

export function openDatabase(connectionString: string): PrismaClient {
  const adapter = new PrismaPg({
    connectionString,
    max: 5,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    // Closed before Neon goes to sleep after five minutes and drops them itself.
    idleTimeoutMillis: 30_000,
    // A lost connection must end in an error, not in a run that waits forever.
    query_timeout: 15_000,
  });
  return new PrismaClient({ adapter });
}
