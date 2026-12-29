import { Investigation } from '../engine/investigation.js';
import type { InvariantRule } from '../engine/invariants.js';
import type { ExecutionLimits } from '../engine/workflow.js';
import type { AskModel } from '../llm/gemini.js';
import { openToolSession } from '../mcp/client.js';
import type { Sandbox } from '../mock-api/sandbox.js';
import { PolicyGuard, type Approval } from '../policy/policy-guard.js';
import { buildRunReport, type RunReport } from '../report/run-report.js';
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
  /** Abort it to cancel the run. The result and report then hold the evidence so far. */
  signal?: AbortSignal;
}

/** The verdict and rules are the report's own, so no caller can show a different answer. */
export type SandboxResult = Omit<AgentResult, 'rules'> & {
  rules: RunReport['rules'];
  report: RunReport;
};

/** Runs the agent once against a new sandbox, then deletes the sandbox. */
export async function investigateSandbox(options: SandboxInvestigation): Promise<SandboxResult> {
  const { startSandbox, approval, rules, askModel, signal, maxRequests = 40 } = options;
  const guard = new PolicyGuard(maxRequests, undefined, signal);
  guard.approve(approval);
  const sandbox = await startSandbox();
  try {
    const investigation = new Investigation({
      baseUrl: sandbox.baseUrl,
      rules,
      limits: options.requestLimits,
    });
    const tools = await openToolSession({ investigation, guard, startSandbox, signal });
    try {
      const result = await runAgent({
        tools,
        askModel,
        instructions: writeInstructions(rules, approval),
        limits: options.agentLimits,
        onEvent: options.onEvent,
        signal,
      });
      const report = buildRunReport(investigation, result);
      return { ...result, verdict: report.outcome, rules: report.rules, report };
    } finally {
      await tools.close();
    }
  } finally {
    await sandbox.close();
  }
}
