import { END, ReducedValue, START, StateGraph, StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import {
  GeminiError,
  toolResultStep,
  userStep,
  type AskModel,
  type OpaqueStep,
  type ToolCall,
} from '../llm/gemini.js';
import type { RateLimitInfo } from '../llm/rate-limit.js';
import type { ToolClient, ToolResult } from '../mcp/client.js';
import { tools as knownTools, type ToolName, type ToolOutput } from '../mcp/tools.js';
import { START_MESSAGE } from './prompt.js';

export interface AgentLimits {
  /** Replies we ask Gemini for. */
  maxDecisions: number;
  /** Checked before each decision, so the last one can go over by its own size. */
  maxTokens: number;
  maxToolCalls: number;
  /** Covers decisions and tool calls. The final proof has its own replay limit. */
  maxDurationMs: number;
}

export const DEFAULT_AGENT_LIMITS: AgentLimits = {
  maxDecisions: 25,
  maxTokens: 200_000,
  maxToolCalls: 60,
  maxDurationMs: 5 * 60_000,
};

export type StopReason =
  | 'cancelled'
  | 'proof_verified'
  | 'model_finished'
  | 'decision_limit'
  | 'token_limit'
  | 'tool_call_limit'
  | 'time_limit'
  | 'model_error'
  | 'tool_error';

export type Proof = ToolOutput<'minimize_failure'>;
export type RuleResult = ToolOutput<'get_workflow_state'>['rules'][number];

/** One finished proof, and how many requests the run had made before it. */
interface ProofAttempt {
  proof: Proof;
  requests: number;
}

/** Safe to log or show: our own names, numbers and codes only, never reasoning or arguments. */
export type AgentEvent =
  | { type: 'decision'; number: number; totalTokens: number; toolCalls: number }
  | { type: 'retry'; errorCode: string; rateLimit: RateLimitInfo | null; waitMs: number }
  | { type: 'tool'; name: ToolName | 'unknown_tool'; operationId?: string; result: string; invalidFields?: string[] }
  | { type: 'stopped'; reason: StopReason; errorCode: string | null }
  | { type: 'fallback_proof'; ruleId: string };

export interface AgentResult {
  /**
   * Decided by code, never by Gemini.
   * no_violation_found: every rule passed and the agent chose to stop. This is not proof
   * that the API is correct. inconclusive: the evidence or the investigation is incomplete.
   */
  verdict: 'bug_verified' | 'violation_not_verified' | 'no_violation_found' | 'inconclusive';
  stopReason: StopReason;
  errorCode: string | null;
  /** Set when a Gemini limit ended the run. */
  rateLimit: RateLimitInfo | null;
  rules: RuleResult[];
  proofs: Proof[];
  /** What Gemini said when it stopped by itself. A claim, not evidence. */
  closingText: string | null;
  usage: { decisions: number; totalTokens: number; toolCalls: number; durationMs: number };
}

export interface AgentOptions {
  tools: ToolClient;
  askModel: AskModel;
  instructions: string;
  limits?: Partial<AgentLimits>;
  onEvent?: (event: AgentEvent) => void;
  /** Abort it to cancel the run. The evidence so far is still returned. */
  signal?: AbortSignal;
}

const list = <Item>() =>
  new ReducedValue(z.array(z.custom<Item>()).default(() => []), {
    inputSchema: z.array(z.custom<Item>()),
    reducer: (current: Item[], added: Item[]) => [...current, ...added],
  });

/** Plain data only. Clients, keys and settings are never part of the state. */
const AgentState = new StateSchema({
  conversation: list<OpaqueStep>(),
  proofs: list<ProofAttempt>(),
  pendingCalls: z.array(z.custom<ToolCall>()).default(() => []),
  decisions: z.number().default(0),
  totalTokens: z.number().default(0),
  toolCalls: z.number().default(0),
  requests: z.number().default(0),
  stopReason: z.custom<StopReason>().nullable().default(null),
  errorCode: z.string().nullable().default(null),
  rateLimit: z.custom<RateLimitInfo>().nullable().default(null),
  closingText: z.string().nullable().default(null),
  rules: z.array(z.custom<RuleResult>()).default(() => []),
});

/** @langchain/core would send the whole conversation, with its reasoning, to LangSmith. */
function refuseTracing(): void {
  const names = ['LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2', 'LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2'];
  if (names.some((name) => process.env[name]?.trim().toLowerCase() === 'true')) {
    throw new Error('Turn off LangSmith tracing before running the agent.');
  }
}

function describeResult(result: ToolResult<ToolName>): string {
  if (!result.ok) return result.error.code;
  if ('response' in result.output) return String(result.output.response.status);
  return 'ok';
}

/** Gemini can invent any text as a tool name, so events show only names from our own list. */
const eventToolName = (name: string) =>
  Object.hasOwn(knownTools, name) ? (name as ToolName) : 'unknown_tool';

/**
 * Whether code should try a proof before the run ends. A clear answer is not questioned again
 * on the same evidence: repeating a proof until it succeeds would make 3/3 meaningless.
 */
function needsProof(ruleId: string, proofs: ProofAttempt[], requests: number): boolean {
  const last = proofs.findLast(({ proof }) => proof.ruleId === ruleId);
  if (!last) return true;
  if (last.proof.status === 'verified') return false;
  return last.proof.status === 'inconclusive' || last.requests < requests;
}

/** What the agent's own view supports. The report also checks that each rule was really tested. */
function decideVerdict(stopReason: StopReason, rules: RuleResult[], proofs: Proof[]) {
  if (proofs.some((proof) => proof.status === 'verified')) return 'bug_verified';
  if (rules.some((rule) => rule.status === 'violated')) return 'violation_not_verified';
  const allPassed = rules.length > 0 && rules.every((rule) => rule.status === 'passed');
  return allPassed && stopReason === 'model_finished' ? 'no_violation_found' : 'inconclusive';
}

/**
 * Runs one investigation: decide -> act -> decide, until something ends it, then finish.
 * Gemini only chooses tools. Code runs them, enforces every limit and decides the verdict.
 */
export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  refuseTracing();
  const { tools, askModel, instructions, signal, onEvent = () => {} } = options;
  const limits = { ...DEFAULT_AGENT_LIMITS, ...options.limits };
  // NaN would make every comparison false and silently remove a limit.
  if (Object.values(limits).some((limit) => !Number.isInteger(limit) || limit < 1)) {
    throw new RangeError('Agent limits must be whole numbers of 1 or more.');
  }
  const declarations = await tools.listTools();
  const startedAt = performance.now();
  const timeUp = AbortSignal.timeout(limits.maxDurationMs);
  const interrupted = signal ? AbortSignal.any([signal, timeUp]) : timeUp;
  const interruption = (): StopReason => (signal?.aborted ? 'cancelled' : 'time_limit');

  const stop = (stopReason: StopReason, errorCode: string | null = null) => {
    onEvent({ type: 'stopped', reason: stopReason, errorCode });
    return { stopReason, errorCode, pendingCalls: [] };
  };

  async function decide(state: typeof AgentState.State): Promise<typeof AgentState.Update> {
    if (interrupted.aborted) return stop(interruption());
    if (state.decisions >= limits.maxDecisions) return stop('decision_limit');
    if (state.totalTokens >= limits.maxTokens) return stop('token_limit');
    if (state.toolCalls >= limits.maxToolCalls) return stop('tool_call_limit');

    const decisions = state.decisions + 1;
    try {
      const { conversation } = state;
      const reply = await askModel({
        instructions,
        conversation,
        tools: declarations,
        signal: interrupted,
        onRetry: ({ error, waitMs }) =>
          onEvent({
            type: 'retry',
            errorCode: error.code,
            rateLimit: error.rateLimit ?? null,
            waitMs,
          }),
      });
      const totalTokens = state.totalTokens + reply.totalTokens;
      onEvent({ type: 'decision', number: decisions, totalTokens, toolCalls: reply.calls.length });
      const update = { conversation: reply.steps, decisions, totalTokens };
      if (reply.calls.length > 0) return { ...update, pendingCalls: reply.calls };
      return { ...update, ...stop('model_finished'), closingText: reply.text.trim() || null };
    } catch (error) {
      if (interrupted.aborted) return { decisions, ...stop(interruption()) };
      if (error instanceof GeminiError) {
        const rateLimit = error.rateLimit ?? null;
        return { decisions, rateLimit, ...stop('model_error', error.code) };
      }
      throw error;
    }
  }

  /** Runs the calls of one reply in order. Later calls may depend on earlier ones. */
  async function act(state: typeof AgentState.State): Promise<typeof AgentState.Update> {
    const results: OpaqueStep[] = [];
    const proofs: ProofAttempt[] = [];
    let { toolCalls, requests, rules } = state;
    let earlierCallFailed = false;
    const progress = () => ({ toolCalls, requests, rules, proofs });

    for (const call of state.pendingCalls) {
      if (earlierCallFailed) {
        // Gemini chose this call before it knew about the failure, so let it choose again.
        const message = 'Not run, because an earlier call in the same reply failed.';
        results.push(toolResultStep(call, { ok: false, error: { code: 'SKIPPED', message } }));
        continue;
      }
      if (interrupted.aborted) return { ...progress(), ...stop(interruption()) };
      if (toolCalls >= limits.maxToolCalls) return { ...progress(), ...stop('tool_call_limit') };
      toolCalls += 1;
      if (call.name === 'execute_request') requests += 1;

      let result: ToolResult<ToolName>;
      try {
        result = await tools.callTool(call.name as ToolName, call.arguments);
      } catch {
        // The connection to our own tools failed. The message could hold internal details.
        return { ...progress(), ...stop('tool_error', 'TOOL_CONNECTION_FAILED') };
      }
      const operationId = call.arguments.operationId;
      onEvent({
        type: 'tool',
        name: eventToolName(call.name),
        ...(result.ok && typeof operationId === 'string' && { operationId }),
        result: describeResult(result),
        ...(!result.ok &&
          result.error.fields && { invalidFields: result.error.fields.map(({ field }) => field) }),
      });
      results.push(toolResultStep(call, result));
      earlierCallFailed = !result.ok;

      if (result.ok && call.name === 'get_workflow_state') {
        rules = (result.output as ToolOutput<'get_workflow_state'>).rules;
      }
      if (result.ok && call.name === 'minimize_failure') {
        const proof = result.output as Proof;
        proofs.push({ proof, requests });
        if (proof.status === 'verified') return { ...progress(), ...stop('proof_verified') };
      }
    }
    return { conversation: results, ...progress(), pendingCalls: [] };
  }

  /** Reads the final evidence and proves any violation that still needs a proof. */
  async function finish(state: typeof AgentState.State): Promise<typeof AgentState.Update> {
    // If the final read fails, an older violation still counts, but an older pass does not.
    let rules: RuleResult[] = state.rules.filter((rule) => rule.status === 'violated');
    let { errorCode } = state;
    const proofs: ProofAttempt[] = [];
    try {
      const evidence = await tools.callTool('get_workflow_state');
      if (evidence.ok) rules = evidence.output.rules;
      else errorCode ??= evidence.error.code;
      for (const { ruleId, status } of rules) {
        // Nothing new starts after a cancellation, but the evidence above is still read.
        if (signal?.aborted) break;
        if (status !== 'violated' || !needsProof(ruleId, state.proofs, state.requests)) continue;
        onEvent({ type: 'fallback_proof', ruleId });
        const proof = await tools.callTool('minimize_failure', { ruleId });
        if (proof.ok) proofs.push({ proof: proof.output, requests: state.requests });
        else errorCode ??= proof.error.code;
      }
    } catch {
      errorCode ??= 'TOOL_CONNECTION_FAILED';
    }
    return { rules, proofs, errorCode };
  }

  const graph = new StateGraph(AgentState)
    .addNode('decide', decide)
    .addNode('act', act)
    .addNode('finish', finish)
    .addEdge(START, 'decide')
    .addConditionalEdges('decide', (state) => (state.stopReason ? 'finish' : 'act'), ['act', 'finish'])
    .addConditionalEdges('act', (state) => (state.stopReason ? 'finish' : 'decide'), ['decide', 'finish'])
    .addEdge('finish', END)
    .compile();

  const final = await graph.invoke(
    { conversation: [userStep(START_MESSAGE)] },
    // Two graph steps per decision. Our own limits always end the run first.
    { recursionLimit: 2 * limits.maxDecisions + 5 },
  );

  // The conversation is left out on purpose: it holds Gemini's private reasoning.
  const { rules, errorCode, rateLimit, closingText, decisions, totalTokens, toolCalls } = final;
  const proofs = final.proofs.map(({ proof }) => proof);
  let stopReason = final.stopReason!;
  if (signal?.aborted && stopReason !== 'cancelled' && stopReason !== 'proof_verified') {
    // Cancelled during the last step, for example while code was proving a violation.
    stopReason = 'cancelled';
    onEvent({ type: 'stopped', reason: stopReason, errorCode });
  }
  return {
    verdict: decideVerdict(stopReason, rules, proofs),
    stopReason,
    errorCode,
    rateLimit,
    rules,
    proofs,
    closingText,
    usage: {
      decisions,
      totalTokens,
      toolCalls,
      durationMs: Math.round(performance.now() - startedAt),
    },
  };
}
