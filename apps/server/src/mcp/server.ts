import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { operationIdSchema, operations, type Operation } from '../contracts/shop-api.js';
import { toJsonSchema } from '../contracts/openapi.js';
import { ExecutionError } from '../engine/execution-error.js';
import type { Investigation } from '../engine/investigation.js';
import { PolicyError } from '../policy/policy-guard.js';
import { minimizeRun, ProofRequestError, replayRun, type ProofContext } from './proof-tools.js';
import { tools, type ToolError, type ToolName, type ToolOutput } from './tools.js';

/** One run's evidence, limits and sandboxes. The backend keeps them; the agent never holds them. */
export type ToolServerOptions = ProofContext;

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

function describeState(investigation: Investigation): ToolOutput<'get_workflow_state'> {
  const { attempts, state } = investigation;
  return tools.get_workflow_state.outputSchema.parse({
    requests: attempts.map(({ number, step, record, error }) => ({
      step: number,
      operationId: step.operationId,
      actor: step.actor,
      status: record?.response.status ?? null,
      errorCode: error?.code ?? null,
    })),
    orders: [...state.orders.values()].map(({ status: _status, ...order }) => order),
    payments: [...state.payments.values()],
    refunds: [...state.refunds.values()],
    rules: investigation.checkRules(),
  });
}

function toToolError(error: unknown): ToolError {
  if (
    error instanceof PolicyError ||
    error instanceof ExecutionError ||
    error instanceof ProofRequestError
  ) {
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
export function createToolServer(context: ToolServerOptions): McpServer {
  const { investigation, guard } = context;
  const server = new McpServer({ name: 'traceforge-tools', version: '0.1.0' });

  server.registerTool('list_operations', tools.list_operations, () =>
    respond<'list_operations'>(listOperations),
  );

  // The SDK has already validated the input with our Zod schema.
  server.registerTool('execute_request', tools.execute_request, (step) =>
    respond<'execute_request'>(async () => {
      const stepNumber = guard.reserve(step.operationId, step.actor);
      const { record, error } = await investigation.run(stepNumber, step);
      if (error) throw new ExecutionError(error.code, error.message);
      return tools.execute_request.outputSchema.parse({
        ...record,
        remainingRequests: guard.remainingRequests,
      });
    }),
  );

  server.registerTool('get_workflow_state', tools.get_workflow_state, () =>
    respond<'get_workflow_state'>(() => describeState(investigation)),
  );

  server.registerTool('replay_workflow', tools.replay_workflow, ({ ruleId }) =>
    respond<'replay_workflow'>(() => replayRun(context, ruleId)),
  );

  server.registerTool('minimize_failure', tools.minimize_failure, ({ ruleId }) =>
    respond<'minimize_failure'>(() => minimizeRun(context, ruleId)),
  );
  return server;
}
