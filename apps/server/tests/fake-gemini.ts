import { isDeepStrictEqual } from 'node:util';
import { vi } from 'vitest';

type Step = Record<string, unknown>;
export interface GeminiRequestBody {
  model: string;
  system_instruction: string;
  store: boolean;
  input: Step[];
  tools: { name: string }[];
  generation_config: Record<string, unknown>;
}

/** Tool calls, a closing text, an HTTP error, an exact body, no answer until cancelled, or no network. */
export type FakeReply =
  | { calls: [name: string, args?: object][] }
  | { status: number; error: object; headers?: Record<string, string> }
  | { exactBody: object }
  | string
  | number
  | 'HANG'
  | 'OFFLINE';

export const PRIVATE_THOUGHT = 'private reasoning';
export const FAKE_KEY = 'fake-key-for-tests';
const TOKENS_PER_REPLY = 100;

/**
 * Replaces only requests to Google; the local shop still uses the real fetch.
 * Like Gemini, it refuses a conversation that was changed or has unanswered calls.
 */
export function useFakeGemini(replies: (FakeReply | ((results: unknown[]) => FakeReply))[]) {
  const realFetch = globalThis.fetch;
  const requests: GeminiRequestBody[] = [];
  const problems: string[] = [];
  let expected: Step[] = [];
  let expectedCalls: { id: unknown; name: unknown }[] = [];
  let turn = 0;
  let wasPlanning = false;

  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit = {}) => {
    if (!String(url).startsWith('https://generativelanguage.googleapis.com/')) {
      return realFetch(url, init);
    }
    const body = JSON.parse(String(init.body)) as GeminiRequestBody;
    requests.push(body);
    // The investigation starts a new conversation after the plan was approved.
    const isPlanning = body.tools?.some(({ name }) => name === 'propose_plan') ?? false;
    if (wasPlanning && !isPlanning) {
      expected = [];
      expectedCalls = [];
    }
    wasPlanning = isPlanning;

    const added = body.input.slice(expected.length);
    if (!isDeepStrictEqual(body.input.slice(0, expected.length), expected)) {
      problems.push(`request ${requests.length}: earlier steps were changed`);
    }
    if (expected.length > 0) {
      const answered = added
        .filter((step) => step.type === 'function_result')
        .map((step) => ({ id: step.call_id, name: step.name }));
      if (!isDeepStrictEqual(answered, expectedCalls)) {
        problems.push(`request ${requests.length}: calls and results do not match`);
      }
    }

    const next = replies[turn];
    if (next === undefined) throw new Error('The fake Gemini has no reply left.');
    const results = added
      .filter((step) => step.type === 'function_result')
      .map((step) => JSON.parse((step.result as { text: string }[])[0]!.text) as unknown);
    const reply = typeof next === 'function' ? next(results) : next;
    turn += 1;

    if (reply === 'HANG') {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }
    if (reply === 'OFFLINE') throw new TypeError(`fetch failed, key ${FAKE_KEY}`);
    if (typeof reply === 'object' && 'exactBody' in reply) return Response.json(reply.exactBody);
    if (typeof reply === 'number') {
      // The same request may be sent again, so accept it unchanged.
      return new Response('{"error":{"message":"private provider detail"}}', { status: reply });
    }
    if (typeof reply === 'object' && 'status' in reply) {
      const { status, error, headers } = reply;
      return Response.json({ error }, { status, headers });
    }
    const thought = {
      type: 'thought',
      signature: `signature-${turn}`,
      summary: [{ type: 'text', text: PRIVATE_THOUGHT }],
    };
    const answer =
      typeof reply === 'string'
        ? [{ type: 'model_output', content: [{ type: 'text', text: reply }] }]
        : reply.calls.map(([name, args = {}], index) => ({
            type: 'function_call',
            id: `call-${turn}-${index}`,
            name,
            arguments: args,
            signature: `call-signature-${turn}-${index}`,
          }));
    const steps: Step[] = [thought, ...answer];
    expected = [...body.input, ...steps];
    expectedCalls = steps
      .filter((step) => step.type === 'function_call')
      .map(({ id, name }) => ({ id, name }));
    return Response.json({
      status: typeof reply === 'string' ? 'completed' : 'requires_action',
      steps,
      usage: { total_tokens: TOKENS_PER_REPLY },
    });
  });

  return { requests, problems };
}
