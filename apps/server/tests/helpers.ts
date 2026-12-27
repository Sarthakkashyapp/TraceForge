import { onTestFinished } from 'vitest';
import { startSandbox } from '../src/mock-api/sandbox.js';

/** Starts a shop that closes automatically when the test ends. */
export async function useSandbox(duplicateRefund = false): Promise<string> {
  const sandbox = await startSandbox({ duplicateRefund });
  onTestFinished(() => sandbox.close());
  return sandbox.baseUrl;
}
