import { Client, InMemoryTransport, type Transport } from '@modelcontextprotocol/client';
import { explainInvalidInput } from './input-errors.js';
import { createToolServer, type ToolServerOptions } from './server.js';
import { toolErrorSchema, tools, type ToolError, type ToolName, type ToolOutput } from './tools.js';

export type ToolResult<Name extends ToolName> =
  | { ok: true; output: ToolOutput<Name> }
  | { ok: false; error: ToolError };

/** Everything the agent can do. It holds no address, approval or limit settings. */
export interface ToolClient {
  /** Tool names, descriptions and input schemas, ready to offer to an LLM. */
  listTools(): Promise<{ name: string; description?: string; inputSchema: object }[]>;
  /** Arguments may come straight from an LLM; the server validates them. */
  callTool<Name extends ToolName>(
    name: Name,
    args?: Record<string, unknown>,
  ): Promise<ToolResult<Name>>;
  close(): Promise<void>;
}

/** A proof can need 30 replays, so the SDK's default of one minute is too short. */
const CALL_TIMEOUT_MS = 5 * 60_000;

const failure = (code: string, message: string) => ({ ok: false, error: { code, message } }) as const;

function parseToolError(
  name: ToolName,
  args: Record<string, unknown>,
  content: readonly { type: string; text?: unknown }[],
): { ok: false; error: ToolError } {
  const text = content.map((part) => (typeof part.text === 'string' ? part.text : '')).join('');
  try {
    return { ok: false, error: toolErrorSchema.parse(JSON.parse(text)) };
  } catch {
    // Our tools always send JSON errors. Plain text comes from the SDK's own input check.
    // It can repeat what the model sent, so we replace it with our own explanation.
    const message = 'The input is not valid, so nothing was sent. Correct the listed fields.';
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message, fields: explainInvalidInput(name, args) },
    };
  }
}

export async function connectToolClient(transport: Transport): Promise<ToolClient> {
  const client = new Client({ name: 'traceforge-agent', version: '0.1.0' });
  await client.connect(transport);

  return {
    async listTools() {
      const { tools: found } = await client.listTools();
      return found.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    },
    async callTool<Name extends ToolName>(name: Name, args: Record<string, unknown> = {}) {
      // An LLM can invent a name, whatever the TypeScript type says.
      if (!Object.hasOwn(tools, name)) return failure('UNKNOWN_TOOL', 'This tool does not exist.');
      const result = await client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT_MS });
      if (result.isError) return parseToolError(name, args, result.content);
      const output = tools[name].outputSchema.safeParse(result.structuredContent);
      if (!output.success) return failure('INVALID_OUTPUT', 'The tool returned unexpected data.');
      return { ok: true, output: output.data as ToolOutput<Name> };
    },
    close: () => client.close(),
  };
}

/**
 * Connects a new client and server for one run, inside this process.
 * There is no network port, and each server knows only its own run.
 */
export async function openToolSession(options: ToolServerOptions): Promise<ToolClient> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createToolServer(options).connect(serverTransport);
  return connectToolClient(clientTransport);
}
