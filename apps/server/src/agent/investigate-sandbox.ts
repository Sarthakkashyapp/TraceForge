import { randomUUID } from 'node:crypto';
import type { MockUser, OperationId } from '../contracts/shop-api.js';
import { Investigation, type RunEvidence } from '../engine/investigation.js';
import type { InvariantRule } from '../engine/invariants.js';
import { DEFAULT_MAX_REPLAYS } from '../engine/proof.js';
import type { ExecutionLimits } from '../engine/workflow.js';
import type { AskModel } from '../llm/gemini.js';
import { openToolSession, type ToolClient } from '../mcp/client.js';
import type { Sandbox } from '../mock-api/sandbox.js';
import { ApprovalGate, type DecisionResult } from '../policy/approval-gate.js';
import { DEFAULT_MAX_TOTAL_REQUESTS, PolicyGuard } from '../policy/policy-guard.js';
import { buildRunReport, type RunReport } from '../report/run-report.js';
import {
  DEFAULT_AGENT_LIMITS,
  runAgent,
  type AgentEvent,
  type AgentLimits,
  type AgentResult,
} from './agent.js';

/** Enough to try several ideas, but one operation cannot use up the whole request limit. */
export const DEFAULT_MAX_REQUESTS_PER_OPERATION = 10;

export interface SandboxInvestigation {
  /** Set by a caller that must know the ID before the run starts. Otherwise a new one is made. */
  runId?: string;
  /**
   * Creates the shop, with settings that stay in the backend. Called only after approval.
   * Every request goes to the address it returns, which nothing checks, so only trusted
   * code may supply it.
   */
  startSandbox: () => Promise<Sandbox>;
  /** The most a plan may ask for. This is not an approval. */
  available: { operationIds: readonly OperationId[]; actors: readonly MockUser[] };
  rules: readonly InvariantRule[];
  /** Counts retries, so it must be new for every run. */
  askModel: AskModel;
  /** While testing. */
  maxRequests?: number;
  /** The whole run, including every replay and proof. */
  maxTotalRequests?: number;
  /** While testing. */
  maxRequestsPerOperation?: number;
  approvalTtlMs?: number;
  requestLimits?: Partial<Omit<ExecutionLimits, 'maxRequests'>>;
  agentLimits?: Partial<AgentLimits>;
  onEvent?: (event: AgentEvent) => void;
  /** Abort it to cancel the run. The result and report then hold the evidence so far. */
  signal?: AbortSignal;
}

/** The verdict and rules are the report's own, so no caller can show a different answer. */
export type SandboxResult = Omit<AgentResult, 'rules'> & {
  runId: string;
  rules: RunReport['rules'];
  report: RunReport;
  /** Everything recorded. It can quote internal errors, so show the report instead. */
  evidence: RunEvidence;
};

export interface SandboxRun {
  runId: string;
  /** Passes on the user's answer to an approval_requested event. The input is not trusted. */
  decide: (input: unknown) => DecisionResult;
  result: Promise<SandboxResult>;
}

/**
 * Starts one run. It proposes a plan, then waits for decide(). Only after an approval does it
 * create a shop and test it. The shop is always deleted at the end.
 */
export function startInvestigation(options: SandboxInvestigation): SandboxRun {
  const { startSandbox, available, rules, askModel, onEvent, signal } = options;
  const { maxRequests = 40, maxRequestsPerOperation = DEFAULT_MAX_REQUESTS_PER_OPERATION } = options;
  const { maxTotalRequests = DEFAULT_MAX_TOTAL_REQUESTS } = options;
  if (!Number.isInteger(maxRequestsPerOperation) || maxRequestsPerOperation < 1) {
    throw new RangeError('The limit per operation must be a whole number of 1 or more.');
  }
  const { runId = `run_${randomUUID()}` } = options;
  const maxReplays = DEFAULT_MAX_REPLAYS;
  const gate = new ApprovalGate({ runId, ttlMs: options.approvalTtlMs, signal });
  const guard = new PolicyGuard({
    runId,
    gate,
    maxRequests,
    maxTotalRequests,
    maxReplays,
    cancelled: signal,
  });
  const { maxDecisions, maxToolCalls, maxTokens, maxDurationMs } = {
    ...DEFAULT_AGENT_LIMITS,
    ...options.agentLimits,
  };
  const limits = {
    maxRequests,
    maxTotalRequests,
    maxReplays,
    maxDecisions,
    maxToolCalls,
    maxTokens,
    maxDurationMs,
  };

  let investigation = new Investigation({ baseUrl: null, rules });
  let sandbox: Sandbox | null = null;
  let tools: ToolClient | null = null;

  /** Creates the run's only shop. The graph's prepare node checks the approval just before this. */
  async function openTools(): Promise<ToolClient> {
    sandbox = await startSandbox();
    investigation = new Investigation({
      baseUrl: sandbox.baseUrl,
      rules,
      limits: options.requestLimits,
    });
    tools = await openToolSession({ investigation, guard, startSandbox, signal });
    return tools;
  }

  async function run(): Promise<SandboxResult> {
    try {
      const result = await runAgent({
        runId,
        askModel,
        planContext: { rules, ...available, maxRequestsPerOperation, limits },
        gate,
        openTools,
        limits: options.agentLimits,
        onEvent,
        signal,
      });
      const report = buildRunReport(investigation, result, gate.record);
      const { attempts, replays, proofs } = investigation;
      const evidence = { attempts, replays, proofs };
      return { ...result, runId, verdict: report.outcome, rules: report.rules, report, evidence };
    } finally {
      gate.close();
      try {
        await tools?.close();
      } finally {
        await sandbox?.close();
      }
    }
  }
  return { runId, decide: (input) => gate.decide(input), result: run() };
}
