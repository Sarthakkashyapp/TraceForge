import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createMockApi } from './app.js';
import { createShopState, NO_BUGS, type SeededBugs } from './shop-state.js';

/** What callers receive: an ID, an address and a way to stop. Never the bug settings. */
export interface Sandbox {
  id: string;
  baseUrl: string;
  close(): Promise<void>;
}

/**
 * Starts a fresh shop with its own data on a local-only port.
 * Port 0 asks the operating system for any free port.
 */
export async function startSandbox(bugs: SeededBugs = NO_BUGS, port = 0): Promise<Sandbox> {
  const server = createMockApi(createShopState(bugs)).listen(port, '127.0.0.1');
  await once(server, 'listening');
  const { port: actualPort } = server.address() as AddressInfo;

  return {
    id: `sbx_${randomUUID()}`,
    baseUrl: `http://127.0.0.1:${actualPort}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
