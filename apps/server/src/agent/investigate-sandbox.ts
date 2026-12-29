import { Investigation } from '../engine/investigation.js';
import type { InvariantRule } from '../engine/invariants.js';
import type { ExecutionLimits } from '../engine/workflow.js';
import type { AskModel } from '../llm/gemini.js';
import { openToolSession } from '../mcp/client.js';
import type { Sandbox } from '../mock-api/sandbox.js';
import { PolicyGuard, type Approval } from '../policy/policy-guard.js';
import { runAgent, type AgentEvent, type AgentLimits, type AgentResult } from './agent.js';
import { writeInstructions } from './prompt.js';

export interface SandboxInvestigation {
  /**
   * Creates a new, disposable shop. The run and every replay get their own.
   * The agent cannot choose or see the address. This function does decide it, and nothing
   * here checks it, so trusted backend code must pass one that starts only the bundled shop.
   */
  startSandbox: () => Promise<Sandbox>;
  /** The caller must decide this. There is no default approval. */
  approval: Approval;
  rules: readonly InvariantRule[];
  askModel: AskModel;
  maxRequests?: number;
  requestLimits?: Partial<Omit<ExecutionLimits, 'maxRequests'>>;
  agentLimits?: Partial<AgentLimits>;
  onEvent?: (event: AgentEvent) => void;
}

/** Runs the agent once against a new sandbox, then deletes the sandbox. */
export async function investigateSandbox(options: SandboxInvestigation): Promise<AgentResult> {
  const { startSandbox, approval, rules, askModel, maxRequests = 40 } = options;
  const guard = new PolicyGuard(maxRequests);
  guard.approve(approval);
  const sandbox = await startSandbox();
  try {
    const investigation = new Investigation({
      baseUrl: sandbox.baseUrl,
      rules,
      limits: options.requestLimits,
    });
    const tools = await openToolSession({ investigation, guard, startSandbox });
    try {
      return await runAgent({
        tools,
        askModel,
        instructions: writeInstructions(rules, approval),
        limits: options.agentLimits,
        onEvent: options.onEvent,
      });
    } finally {
      await tools.close();
    }
  } finally {
    await sandbox.close();
  }
}
