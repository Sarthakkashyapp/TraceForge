import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { Investigation } from '../src/engine/investigation.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { workflowStepSchema, type ExecutionLimits } from '../src/engine/workflow.js';
import { openToolSession } from '../src/mcp/client.js';
import { explainInvalidInput } from '../src/mcp/input-errors.js';
import { tools, type ToolName } from '../src/mcp/tools.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import {
  createOrder,
  listProducts,
  payOrder,
  readOrder,
  readPayment,
  refund,
  useFakeApi,
  useSandbox,
  approveAll,
  useGuard,
  type TestApproval,
} from './helpers.js';

async function useTools(
  baseUrl: string,
  {
    approval = approveAll,
    maxRequests = 40,
    limits,
  }: { approval?: TestApproval | null; maxRequests?: number; limits?: Partial<ExecutionLimits> } = {},
) {
  const { guard, setApproval } = useGuard({ approval, maxRequests });
  const investigation = new Investigation({ baseUrl, rules: [REFUND_WITHIN_PAYMENT], limits });
  const client = await openToolSession({ investigation, guard, startSandbox });
  onTestFinished(() => client.close());
  return { client, guard, setApproval, investigation };
}

/** An API that counts requests, so a test can prove that nothing was sent. */
async function useCountingApi() {
  const seen: string[] = [];
  const baseUrl = await useFakeApi((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.end('[]');
  });
  return { baseUrl, seen };
}

describe('MCP tools', () => {
  it('lets a client discover exactly five tools and every shop operation', async () => {
    const { client } = await useTools(await useSandbox(), { approval: null });

    const found = await client.listTools();
    expect(found.map((tool) => tool.name)).toEqual([
      'list_operations',
      'execute_request',
      'get_workflow_state',
      'replay_workflow',
      'minimize_failure',
    ]);
    expect(found[1]?.inputSchema).toMatchObject({ required: ['operationId', 'actor'] });

    // Reading the catalog needs no approval.
    const result = await client.callTool('list_operations');
    if (!result.ok) throw new Error(result.error.message);
    expect(result.output.operations.map((operation) => operation.operationId)).toEqual(
      operationIdSchema.options,
    );
    expect(result.output.operations.find((o) => o.operationId === 'createRefund')).toMatchObject({
      path: '/payments/{id}/refunds',
      changesState: true,
      bodySchema: { required: ['amount'] },
    });
  });

  it.each([
    ['on', true, 201],
    ['off', false, 409],
  ])('runs the refund workflow through MCP with the bug %s', async (_name, bugOn, lastStatus) => {
    const { client } = await useTools(await useSandbox(bugOn));
    const statuses: number[] = [];
    for (const step of [createOrder, payOrder, refund(1000), refund(1000)]) {
      const result = await client.callTool('execute_request', step);
      if (!result.ok) throw new Error(result.error.message);
      statuses.push(result.output.response.status);
    }
    expect(statuses).toEqual([201, 201, 201, lastStatus]);
  });

  it('keeps captured IDs separate between runs', async () => {
    const baseUrl = await useSandbox();
    const first = await useTools(baseUrl);
    const second = await useTools(baseUrl);
    expect(await first.client.callTool('execute_request', createOrder)).toMatchObject({ ok: true });
    expect(await second.client.callTool('execute_request', payOrder)).toMatchObject({
      error: { code: 'UNKNOWN_BINDING' },
    });
  });
});

describe('invalid input', () => {
  it.each([
    ['an unknown operation', { operationId: 'deleteEverything', actor: 'userA' }],
    ['an unknown actor', { operationId: 'listProducts', actor: 'admin' }],
    ['a missing actor', { operationId: 'listProducts' }],
    ['a URL', { ...listProducts, url: 'http://example.com' }],
    ['a request header', { ...listProducts, headers: { 'X-Mock-User': 'userB' } }],
    ['a sandbox ID', { ...listProducts, sandboxId: 'sbx_1' }],
    ['a bad capture source', { ...listProducts, capture: { '$order.id': 'process.env' } }],
  ])('rejects %s and sends nothing', async (_name, args) => {
    const { baseUrl, seen } = await useCountingApi();
    const { client, guard } = await useTools(baseUrl);
    expect(await client.callTool('execute_request', args)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    expect(seen).toEqual([]);
    expect(guard.remainingRequests).toBe(40);
  });

  it.each<[string, object, object[]]>([
    ['a missing field', { actor: 'userA' }, [{ field: 'operationId', problem: 'missing' }]],
    ['a value', { ...listProducts, actor: 'hunter2' }, [{ field: 'actor', problem: 'invalid' }]],
    ['a nested value', { ...createOrder, body: { hunter2: { a: 'hunter2' } } }, [{ field: 'body' }]],
    ['a capture name', { ...createOrder, capture: { hunter2: 'response.id' } }, [{ field: 'capture' }]],
    ['a path value', { ...readOrder, pathParams: { hunter2: 5 } }, [{ field: 'pathParams' }]],
    ['an unknown field', { ...listProducts, hunter2: 'hunter2' }, [{ field: '(other)', problem: 'not_allowed' }]],
  ])('explains %s without repeating what was sent', async (_name, args, fields) => {
    const { baseUrl } = await useCountingApi();
    const { client } = await useTools(baseUrl);
    const result = await client.callTool('execute_request', args as Record<string, unknown>);
    expect(result).toMatchObject({ error: { code: 'INVALID_INPUT', fields } });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('can explain every input field of every tool', () => {
    for (const name of Object.keys(tools) as ToolName[]) {
      const known = Object.keys(tools[name].inputSchema.shape);
      const wrong = Object.fromEntries(known.map((field) => [field, 5]));
      const explained = explainInvalidInput(name, wrong);
      expect(explained.map(({ field }) => field).sort(), name).toEqual(known.sort());
      for (const { expected } of explained) expect(expected).not.toBe('See the tool description.');
    }
  });

  it('refuses a path value that would change the route', async () => {
    const { baseUrl, seen } = await useCountingApi();
    const { client } = await useTools(baseUrl);
    const result = await client.callTool('execute_request', {
      ...readOrder,
      pathParams: { id: '../products' },
    });
    expect(result).toMatchObject({ error: { code: 'INVALID_PATH_PARAMETER' } });
    expect(seen).toEqual([]);
  });

  it.each(['run_shell', 'toString'])('refuses the unknown tool %s', async (name) => {
    const { client } = await useTools(await useSandbox());
    expect(await client.callTool(name as never)).toMatchObject({ error: { code: 'UNKNOWN_TOOL' } });
  });
});

describe('request body', () => {
  const withBody = (body: unknown) => ({ ...createOrder, body });

  it.each([
    ['text', 'prod_keyboard'],
    ['a placeholder', '$order.id'],
    ['a whole number', 1],
    ['a decimal', 1.5],
    ['a boolean', true],
    ['null', null],
  ])('accepts %s and keeps it unchanged', (_name, value) => {
    const step = withBody({ value });
    const parsed = tools.execute_request.inputSchema.parse(step);
    expect(parsed.body).toEqual({ value });
    // The tool only narrows the engine's rules; it never allows something new.
    expect(parsed).toEqual(workflowStepSchema.parse(step));
  });

  it.each([
    ['a nested object', { value: { amount: 1000 } }],
    ['an array', { value: [1000] }],
    ['an empty object', { value: {} }],
    ['a list instead of an object', [1000]],
    ['text instead of an object', 'amount=1000'],
  ])('rejects %s and sends nothing', async (_name, body) => {
    const { baseUrl, seen } = await useCountingApi();
    const { client, guard } = await useTools(baseUrl);
    expect(await client.callTool('execute_request', withBody(body))).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    });
    expect(seen).toEqual([]);
    expect(guard.remainingRequests).toBe(40);
  });

  it('can express the body of every shop operation', async () => {
    const { client } = await useTools(await useSandbox());
    const result = await client.callTool('list_operations');
    if (!result.ok) throw new Error(result.error.message);
    const withBodies = result.output.operations.filter((operation) => operation.bodySchema);
    expect(withBodies).toHaveLength(3);
    for (const { operationId, bodySchema } of withBodies) {
      const fields = Object.values(bodySchema?.properties as Record<string, { type?: string }>);
      expect(fields.length, operationId).toBeGreaterThan(0);
      for (const { type } of fields) {
        expect(['string', 'number', 'integer', 'boolean', 'null'], operationId).toContain(type);
      }
    }
  });

  it('still leaves a wrong flat body for the shop to judge', async () => {
    const { client } = await useTools(await useSandbox());
    const result = await client.callTool('execute_request', withBody({ quantity: 'many' }));
    expect(result).toMatchObject({ ok: true, output: { response: { status: 400 } } });
  });
});

describe('Gemini compatibility', () => {
  /**
   * Gemini answered 400 to a recursive schema on 28 December 2026, then accepted a schema
   * using these keywords. Test a new keyword with a real call before adding it here.
   */
  const ACCEPTED_KEYWORDS = new Set([
    '$schema',
    'additionalProperties',
    'anyOf',
    'default',
    'enum',
    'pattern',
    'properties',
    'propertyNames',
    'required',
    'type',
  ]);

  /** Finds every keyword in a JSON Schema, without mistaking property names for keywords. */
  function listKeywords(schema: unknown): string[] {
    if (schema === null || typeof schema !== 'object') return [];
    const node = schema as Record<string, unknown>;
    const children = [
      ...Object.values(node.properties ?? {}),
      ...((node.anyOf as unknown[] | undefined) ?? []),
      node.additionalProperties,
      node.propertyNames,
    ];
    return [...Object.keys(node), ...children.flatMap(listKeywords)];
  }

  it('publishes only input schemas that Gemini accepts', async () => {
    const { client } = await useTools(await useSandbox());
    const found = await client.listTools();
    expect(found).toHaveLength(Object.keys(tools).length);
    for (const { name, inputSchema } of found) {
      expect(inputSchema, name).toMatchObject({ type: 'object' });
      // References are how a schema becomes recursive, so "$ref" and "$defs" are not allowed.
      const unsupported = listKeywords(inputSchema).filter((word) => !ACCEPTED_KEYWORDS.has(word));
      expect(unsupported, name).toEqual([]);
    }
  });
});

describe('policy guard', () => {
  it.each<[string, TestApproval | null]>([
    ['nothing is approved', null],
    ['the operation is not approved', { operationIds: ['createOrder'], actors: ['userA'] }],
    ['the actor is not approved', { operationIds: ['listProducts'], actors: ['userB'] }],
  ])('refuses the request when %s', async (_name, approval) => {
    const { baseUrl, seen } = await useCountingApi();
    const { client, guard } = await useTools(baseUrl, { approval });
    expect(await client.callTool('execute_request', listProducts)).toMatchObject({
      ok: false,
      error: { code: 'APPROVAL_REQUIRED' },
    });
    expect(seen).toEqual([]);
    expect(guard.remainingRequests).toBe(40);
  });

  it('allows a request after the backend approves it, without resetting the budget', async () => {
    const { baseUrl } = await useCountingApi();
    const { client, setApproval } = await useTools(baseUrl, { maxRequests: 2 });
    await client.callTool('execute_request', listProducts);
    setApproval(null);
    expect(await client.callTool('execute_request', listProducts)).toMatchObject({ ok: false });
    setApproval(approveAll);
    expect(await client.callTool('execute_request', listProducts)).toMatchObject({
      output: { step: 2, remainingRequests: 0 },
    });
  });

  it('counts each operation separately, and a refusal costs nothing', () => {
    const { guard } = useGuard({ maxRequests: 5, maxRequestsPerOperation: 2 });
    guard.reserve('createRefund', 'userA');
    guard.reserve('createRefund', 'userA');
    expect(() => guard.reserve('createRefund', 'userA')).toThrow('reached its limit of 2');
    expect(guard.remainingRequests).toBe(3);
    expect(guard.reserve('listProducts', 'userA')).toBe(3);
  });

  it('allows nothing when an operation limit is not a number', () => {
    const { guard } = useGuard({ maxRequestsPerOperation: Number.NaN });
    expect(() => guard.reserve('listProducts', 'userA')).toThrow('reached its limit');
  });

  it('enforces the limit when requests arrive together', async () => {
    const { baseUrl, seen } = await useCountingApi();
    const { client } = await useTools(baseUrl, { maxRequests: 2 });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => client.callTool('execute_request', listProducts)),
    );
    expect(seen).toHaveLength(2);
    expect(results.filter((result) => result.ok)).toHaveLength(2);
    expect(results.find((result) => !result.ok)).toMatchObject({
      error: { code: 'LIMIT_REACHED' },
    });
  });

  it('counts requests that fail', async () => {
    const baseUrl = await useFakeApi((_req, res) => res.end('<html>'));
    const { client } = await useTools(baseUrl, { maxRequests: 1 });
    const call = () => client.callTool('execute_request', listProducts);
    expect(await call()).toMatchObject({ error: { code: 'INVALID_RESPONSE' } });
    expect(await call()).toMatchObject({ error: { code: 'LIMIT_REACHED' } });
  });

  it.each([Number.NaN, -1, 1.5, Infinity])('does not accept %s as a limit', (limit) => {
    expect(() => useGuard({ maxRequests: limit })).toThrow(RangeError);
    expect(() => useGuard({ maxReplays: limit })).toThrow(RangeError);
    expect(() => useGuard({ maxTotalRequests: limit })).toThrow(RangeError);
  });

  it('applies the timeout and response size limits', async () => {
    const slow = await useTools(await useFakeApi(() => {}), { limits: { requestTimeoutMs: 100 } });
    expect(await slow.client.callTool('execute_request', listProducts)).toMatchObject({
      error: { code: 'REQUEST_TIMEOUT' },
    });
    const large = await useTools(await useFakeApi((_req, res) => res.end('x'.repeat(500))), {
      limits: { maxResponseBytes: 100 },
    });
    expect(await large.client.callTool('execute_request', listProducts)).toMatchObject({
      error: { code: 'RESPONSE_TOO_LARGE' },
    });
  });
});

describe('information leakage', () => {
  it('never shows bug settings, shop internals or the sandbox address', async () => {
    const baseUrl = await useSandbox(true);
    const { client } = await useTools(baseUrl);
    const seen: unknown[] = [await client.listTools(), await client.callTool('list_operations')];
    for (const step of [
      listProducts,
      createOrder,
      readOrder,
      payOrder,
      refund(1000),
      refund(1000),
      refund(5000), // rejected by the shop
      readPayment,
      { ...readOrder, actor: 'userB' }, // refused by the guard
      { ...listProducts, bugs: true }, // invalid input
    ]) {
      seen.push(await client.callTool('execute_request', step));
    }
    // The last input is echoed back as an unrecognized key, so it is checked separately.
    expect(seen.pop()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    seen.push(await client.callTool('get_workflow_state'));
    const text = JSON.stringify(seen);
    expect(text).toContain('"status":"violated"');
    expect(text).toContain('REFUND_EXCEEDS_BALANCE');
    expect(text).not.toMatch(/duplicateRefund|bug|seeded|ownerId|sandbox|sbx_|127\.0\.0\.1/i);
    expect(text).not.toContain(`:${new URL(baseUrl).port}`);
  });

  it('describes the tools identically whether the bug is on or off', async () => {
    const describeTools = async (bugOn: boolean) => {
      const { client } = await useTools(await useSandbox(bugOn));
      return [await client.listTools(), await client.callTool('list_operations')];
    };
    expect(await describeTools(true)).toEqual(await describeTools(false));
  });

  it('removes response fields that are not in the API contract', async () => {
    const product = { id: 'p', name: 'Pen', price: 5, stock: 1, secret: 'MARKER' };
    const baseUrl = await useFakeApi((_req, res) => res.end(JSON.stringify([product])));
    const { client } = await useTools(baseUrl);
    const result = await client.callTool('execute_request', listProducts);
    expect(result).toMatchObject({ ok: true });
    expect(JSON.stringify(result)).not.toContain('MARKER');
  });

  it('hides the details of an unexpected error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const { client, guard } = await useTools(await useSandbox());
    vi.spyOn(guard, 'reserve').mockImplementation(() => {
      throw new Error('MARKER at C:/private/path');
    });
    expect(await client.callTool('execute_request', listProducts)).toEqual({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Unexpected tool error.' },
    });
    expect(log).toHaveBeenCalledOnce();
  });

  it('gives the agent no way to approve or change limits', async () => {
    const { client } = await useTools(await useSandbox());
    expect(Object.keys(client).sort()).toEqual(['callTool', 'close', 'listTools']);
  });
});
