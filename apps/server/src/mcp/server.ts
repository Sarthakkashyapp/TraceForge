import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { operationIdSchema, operations, type Operation } from '../contracts/shop-api.js';
import { toJsonSchema } from '../contracts/openapi.js';
import type { Bindings } from '../engine/bindings.js';
import { ExecutionError } from '../engine/execution-error.js';
import { executeStep } from '../engine/executor.js';
import { DEFAULT_LIMITS, type ExecutionLimits } from '../engine/workflow.js';
import { PolicyError, type PolicyGuard } from '../policy/policy-guard.js';
import { tools, type ToolError, type ToolName, type ToolOutput } from './tools.js';

export interface ToolServerOptions {
  /** Address of this run's sandbox. The agent never sees or chooses it. */
  baseUrl: string;
  guard: PolicyGuard;
  limits?: Partial<Omit<ExecutionLimits, 'maxRequests'>>;
}

function listOperations(): ToolOutput<'list_operations'> {
  return tools.list_operations.outputSchema.parse({
    operations: operationIdSchema.options.map((operationId) => {
      const operation: Operation = operations[operationId];
      const { summary, method, path, changesState, bodySchema, successSchema } = operation;
      return {
        operationId,
        summary,
        method,
        path,
        changesState,
        ...(bodySchema && { bodySchema: toJsonSchema(bodySchema, 'input') }),
        responseSchema: toJsonSchema(successSchema, 'output'),
      };
    }),
  });
}

function toToolError(error: unknown): ToolError {
  if (error instanceof PolicyError || error instanceof ExecutionError) {
    return { code: error.code, message: error.message };
  }
  // The real message could contain internal details, so it stays in our log.
  console.error('MCP tool error:', error);
  return { code: 'INTERNAL_ERROR', message: 'Unexpected tool error.' };
}

/** Every tool answers through here, so no unexpected error text reaches the agent. */
async function respond<Name extends ToolName>(
  work: () => ToolOutput<Name> | Promise<ToolOutput<Name>>,
): Promise<CallToolResult> {
  try {
    const output = await work();
    return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify(toToolError(error)) }] };
  }
}

/** Creates the MCP server for one run. */
export function createToolServer({ baseUrl, guard, limits }: ToolServerOptions): McpServer {
  const server = new McpServer({ name: 'traceforge-tools', version: '0.1.0' });
  const executionLimits = { ...DEFAULT_LIMITS, ...limits };
  const bindings: Bindings = new Map();

  server.registerTool('list_operations', tools.list_operations, () =>
    respond<'list_operations'>(listOperations),
  );

  // The SDK has already validated the input with our Zod schema.
  server.registerTool('execute_request', tools.execute_request, (step) =>
    respond<'execute_request'>(async () => {
      const stepNumber = guard.reserve(step.operationId, step.actor);
      const record = await executeStep({
        baseUrl,
        stepNumber,
        step,
        bindings,
        limits: executionLimits,
      });
      return tools.execute_request.outputSchema.parse({
        ...record,
        remainingRequests: guard.remainingRequests,
      });
    }),
  );
  return server;
}
