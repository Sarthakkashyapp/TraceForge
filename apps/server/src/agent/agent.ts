import {
  Command,
  END,
  interrupt,
  isInterrupted,
  MemorySaver,
  ReducedValue,
  START,
  StateGraph,
  StateSchema,
} from '@langchain/langgraph';
import { z } from 'zod';
import {
  GeminiError,
  toolResultStep,
  userStep,
  type AskModel,
  type ModelReply,
  type OpaqueStep,
  type ToolCall,
} from '../llm/gemini.js';
import type { RateLimitInfo } from '../llm/rate-limit.js';
import type { ToolClient, ToolResult } from '../mcp/client.js';
import { tools as knownTools, type ToolName, type ToolOutput } from '../mcp/tools.js';
import type { ApprovalGate, ApprovalRequest, ApprovalStatus } from '../policy/approval-gate.js';
import { planTool, reviewPlan, type PlanContext } from './plan.js';
import { PLAN_MESSAGE, writeInstructions, writePlanInstructions, writeStartMessage } from './prompt.js';

export interface AgentLimits {
  /** Replies we ask Gemini for, planning included. */
  maxDecisions: number;
  /** Checked before each decision, so the last one can go over by its own size. */
  maxTokens: number;
  maxToolCalls: number;
  /** Covers decisions and tool calls after approval. The final proof has its own replay limit. */
  maxDurationMs: number;
  /** Covers planning only. The wait for the user has its own time limit. */
  maxPlanningMs: number;
}

/** The first plan and two corrections. */
export const MAX_PLAN_ATTEMPTS = 3;

export const DEFAULT_AGENT_LIMITS: AgentLimits = {
  maxDecisions: 25,
  maxTokens: 200_000,
  maxToolCalls: 60,
  maxDurationMs: 5 * 60_000,
  maxPlanningMs: 2 * 60_000,
};

export type StopReason =
  | 'plan_invalid'
  | 'plan_rejected'
  | 'approval_expired'
  /** Something tried to continue without an approval. */
  | 'not_approved'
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

/** One request to the disposable shop and its answer, as our own code recorded them. */
export type Exchange = Pick<ToolOutput<'execute_request'>, 'actor' | 'request' | 'response'>;

/**
 * Safe to log or show: our own names, numbers and codes, never Gemini's reasoning. An exchange
 * holds shop data and values chosen by Gemini, so show it as plain text.
 */
export type AgentEvent =
  /** For the user who decides. Its text was written by Gemini, so show it as plain text. */
  | { type: 'approval_requested'; request: ApprovalRequest }
  | { type: 'approval_decided'; status: ApprovalStatus; decidedAt: string | null }
  | { type: 'plan_invalid'; attempt: number; problems: string[] }
  | { type: 'decision'; number: number; tokens: number; totalTokens: number; toolCalls: number; latencyMs: number }
  | { type: 'retry'; errorCode: string; rateLimit: RateLimitInfo | null; waitMs: number; latencyMs: number | null }
  | { type: 'model_failed'; errorCode: string; latencyMs: number | null }
  | {
      type: 'tool';
      name: ToolName | 'unknown_tool';
      /** An error code, an HTTP status, or what a replay or proof showed. */
      result: string;
      ok: boolean;
      durationMs: number;
      operationId?: string;
      invalidFields?: string[];
      exchange?: Exchange;
    }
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
  /** The duration leaves out the wait for the user. */
  usage: { decisions: number; totalTokens: number; toolCalls: number; durationMs: number };
}

export interface AgentOptions {
  runId: string;
  askModel: AskModel;
  planContext: PlanContext;
  /** Decides whether the run may act. The graph only asks it; it never tells it anything but the plan. */
  gate: ApprovalGate;
  /** Creates the shop and its tools. Called once, and only after approval. */
  openTools: () => Promise<ToolClient>;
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
  planning: list<OpaqueStep>(),
  planAttempts: z.number().default(0),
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
  if ('outcome' in result.output) return result.output.outcome;
  if ('minimization' in result.output) return result.output.status;
  return 'ok';
}

const toExchange = ({ actor, request, response }: ToolOutput<'execute_request'>): Exchange => ({
  actor,
  request,
  response,
});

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

const REFUSALS: Record<ApprovalStatus, StopReason | null> = {
  approved: null,
  pending: 'not_approved',
  rejected: 'plan_rejected',
  expired: 'approval_expired',
  cancelled: 'cancelled',
};

/**
 * Builds the graph of one run: propose -> approval -> prepare -> decide -> act -> decide ... -> finish.
 * Gemini only writes a plan and chooses tools. Code runs them, enforces every limit and
 * decides the verdict. Exported so that tests can attack it directly.
 */
export function createAgentGraph(options: AgentOptions) {
  refuseTracing();
  const { runId, askModel, planContext, gate, openTools, signal, onEvent = () => {} } = options;
  const limits = { ...DEFAULT_AGENT_LIMITS, ...options.limits };
  // NaN would make every comparison false and silently remove a limit.
  if (Object.values(limits).some((limit) => !Number.isInteger(limit) || limit < 1)) {
    throw new RangeError('Agent limits must be whole numbers of 1 or more.');
  }
  /** Exists only after approval. Without it, no node can reach the shop. */
  let tools: ToolClient | null = null;
  let declarations: Awaited<ReturnType<ToolClient['listTools']>> = [];
  let instructions = '';
  let timeUp = AbortSignal.timeout(limits.maxPlanningMs);
  const isInterruptedNow = () => Boolean(signal?.aborted) || timeUp.aborted;
  const interruption = (): StopReason => (signal?.aborted ? 'cancelled' : 'time_limit');

  const stop = (stopReason: StopReason, errorCode: string | null = null) => {
    onEvent({ type: 'stopped', reason: stopReason, errorCode });
    return { stopReason, errorCode, pendingCalls: [] };
  };
  /** Asks the gate, never the graph: a resume value or a jump to another node proves nothing. */
  const refusal = (): StopReason | null => (gate.status ? REFUSALS[gate.status] : 'not_approved');

  type State = typeof AgentState.State;
  type Update = typeof AgentState.Update;

  /** Checks every limit, then asks Gemini once. Planning and testing share the same limits. */
  async function ask(
    state: State,
    request: Pick<Parameters<AskModel>[0], 'instructions' | 'conversation' | 'tools'>,
  ): Promise<{ reply: ModelReply; update: Update } | { reply: null; update: Update }> {
    const refuse = (reason: StopReason) => ({ reply: null, update: stop(reason) });
    if (isInterruptedNow()) return refuse(interruption());
    if (state.decisions >= limits.maxDecisions) return refuse('decision_limit');
    if (state.totalTokens >= limits.maxTokens) return refuse('token_limit');
    if (state.toolCalls >= limits.maxToolCalls) return refuse('tool_call_limit');

    const decisions = state.decisions + 1;
    try {
      const reply = await askModel({
        ...request,
        signal: signal ? AbortSignal.any([signal, timeUp]) : timeUp,
        onRetry: ({ error, waitMs }) =>
          onEvent({
            type: 'retry',
            errorCode: error.code,
            rateLimit: error.rateLimit ?? null,
            waitMs,
            latencyMs: error.latencyMs,
          }),
      });
      const totalTokens = state.totalTokens + reply.totalTokens;
      onEvent({
        type: 'decision',
        number: decisions,
        tokens: reply.totalTokens,
        totalTokens,
        toolCalls: reply.calls.length,
        latencyMs: reply.latencyMs,
      });
      return { reply, update: { decisions, totalTokens } };
    } catch (error) {
      if (isInterruptedNow()) return { reply: null, update: { decisions, ...stop(interruption()) } };
      if (error instanceof GeminiError) {
        const rateLimit = error.rateLimit ?? null;
        onEvent({ type: 'model_failed', errorCode: error.code, latencyMs: error.latencyMs });
        return { reply: null, update: { decisions, rateLimit, ...stop('model_error', error.code) } };
      }
      throw error;
    }
  }

  /** Asks Gemini for a plan and checks all of it. Only a valid plan is submitted for approval. */
  async function propose(state: State): Promise<Update> {
    const { reply, update } = await ask(state, {
      instructions: writePlanInstructions(planContext),
      conversation: [userStep(PLAN_MESSAGE), ...state.planning],
      tools: [planTool],
    });
    if (!reply) return update;
    const review = reviewPlan(reply, planContext);
    if (review.ok) {
      // Cancelled or out of time while Gemini answered: do not bother the user.
      if (isInterruptedNow()) return { ...update, ...stop(interruption()) };
      onEvent({ type: 'approval_requested', request: gate.request(review.plan, review.scope) });
      return update;
    }
    const planAttempts = state.planAttempts + 1;
    onEvent({ type: 'plan_invalid', attempt: planAttempts, problems: review.problems });
    if (planAttempts >= MAX_PLAN_ATTEMPTS) return { ...update, ...stop('plan_invalid') };
    const answer = { ok: false, error: { code: 'INVALID_PLAN', problems: review.problems } };
    const corrections =
      reply.calls.length > 0
        ? reply.calls.map((call) => toolResultStep(call, answer))
        : [userStep(JSON.stringify(answer))];
    return { ...update, planAttempts, planning: [...reply.steps, ...corrections] };
  }

  /**
   * Pauses until the gate has an answer. LangGraph runs this node again from its first line
   * when it resumes, so it must not do anything else. The resume value is never read: any
   * value would resume the graph, so with a pending request the node just pauses again.
   */
  function approval(): Update {
    while (gate.status === 'pending') interrupt({ waitingFor: 'approval' });
    if (gate.record) {
      const { status, decidedAt } = gate.record;
      onEvent({ type: 'approval_decided', status, decidedAt });
    }
    const reason = refusal();
    return reason ? stop(reason) : {};
  }

  /**
   * Creates the shop and starts the clock. The first point where anything can be sent.
   * There must be no `await` between these checks and openTools: then nothing can cancel the
   * run in between, and an approval, once given, never changes.
   */
  async function prepare(): Promise<Update> {
    const reason = refusal();
    if (reason) return stop(reason);
    if (signal?.aborted) return stop('cancelled');
    const { plan, scope } = gate.record!;
    try {
      tools = await openTools();
      declarations = await tools.listTools();
    } catch {
      // The message could hold internal details.
      return stop('tool_error', 'SANDBOX_FAILED');
    }
    instructions = writeInstructions(scope);
    timeUp = AbortSignal.timeout(limits.maxDurationMs);
    return { conversation: [userStep(writeStartMessage(plan))] };
  }

  async function decide(state: State): Promise<Update> {
    const reason = refusal() ?? (tools ? null : 'not_approved');
    if (reason) return stop(reason);
    const { reply, update } = await ask(state, {
      instructions,
      conversation: state.conversation,
      tools: declarations,
    });
    if (!reply) return update;
    const answered = { ...update, conversation: reply.steps };
    if (reply.calls.length > 0) return { ...answered, pendingCalls: reply.calls };
    return { ...answered, ...stop('model_finished'), closingText: reply.text.trim() || null };
  }

  /** Runs the calls of one reply in order. Later calls may depend on earlier ones. */
  async function act(state: State): Promise<Update> {
    const reason = refusal();
    if (!tools || reason) return stop(reason ?? 'not_approved');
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
      if (isInterruptedNow()) return { ...progress(), ...stop(interruption()) };
      if (toolCalls >= limits.maxToolCalls) return { ...progress(), ...stop('tool_call_limit') };
      toolCalls += 1;
      if (call.name === 'execute_request') requests += 1;

      let result: ToolResult<ToolName>;
      const startedAt = performance.now();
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
        ok: result.ok,
        durationMs: Math.round(performance.now() - startedAt),
        ...(result.ok && 'response' in result.output && { exchange: toExchange(result.output) }),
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
  async function finish(state: State): Promise<Update> {
    if (!tools) return {};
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
        const startedAt = performance.now();
        const proof = await tools.callTool('minimize_failure', { ruleId });
        onEvent({
          type: 'tool',
          name: 'minimize_failure',
          result: describeResult(proof),
          ok: proof.ok,
          durationMs: Math.round(performance.now() - startedAt),
        });
        if (proof.ok) proofs.push({ proof: proof.output, requests: state.requests });
        else errorCode ??= proof.error.code;
      }
    } catch {
      errorCode ??= 'TOOL_CONNECTION_FAILED';
    }
    return { rules, proofs, errorCode };
  }

  const graph = new StateGraph(AgentState)
    .addNode('propose', propose)
    .addNode('approval', approval)
    .addNode('prepare', prepare)
    .addNode('decide', decide)
    .addNode('act', act)
    .addNode('finish', finish)
    .addEdge(START, 'propose')
    .addConditionalEdges(
      'propose',
      (state) => (state.stopReason ? 'finish' : gate.status ? 'approval' : 'propose'),
      ['propose', 'approval', 'finish'],
    )
    .addConditionalEdges('approval', (state) => (state.stopReason ? 'finish' : 'prepare'), ['prepare', 'finish'])
    .addConditionalEdges('prepare', (state) => (state.stopReason ? 'finish' : 'decide'), ['decide', 'finish'])
    .addConditionalEdges('decide', (state) => (state.stopReason ? 'finish' : 'act'), ['act', 'finish'])
    .addConditionalEdges('act', (state) => (state.stopReason ? 'finish' : 'decide'), ['decide', 'finish'])
    .addEdge('finish', END)
    // Pausing needs a checkpointer. This one is new for every run and disappears with it.
    .compile({ checkpointer: new MemorySaver() });

  const config = {
    configurable: { thread_id: runId },
    // Two graph steps per decision. Our own limits always end the run first.
    recursionLimit: 2 * limits.maxDecisions + 10,
  };
  return { graph, config };
}

/** Runs one investigation. It waits in the middle until the gate has the user's answer. */
export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  const { gate, signal, onEvent = () => {} } = options;
  const { graph, config } = createAgentGraph(options);
  const startedAt = performance.now();
  let waitedMs = 0;
  let final = await graph.invoke({}, config);
  if (isInterrupted(final)) {
    const pausedAt = performance.now();
    await gate.settled();
    waitedMs = performance.now() - pausedAt;
    // The value only wakes the graph. The approval node reads the answer from the gate.
    final = await graph.invoke(new Command({ resume: true }), config);
  }

  // The conversation is left out on purpose: it holds Gemini's private reasoning.
  const { rules, errorCode, rateLimit, closingText, decisions, totalTokens, toolCalls } = final;
  const proofs = final.proofs.map(({ proof }) => proof);
  let stopReason = final.stopReason!;
  const alreadyFinal: StopReason[] = ['cancelled', 'proof_verified', 'plan_rejected', 'approval_expired'];
  if (signal?.aborted && !alreadyFinal.includes(stopReason)) {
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
      durationMs: Math.round(performance.now() - startedAt - waitedMs),
    },
  };
}
