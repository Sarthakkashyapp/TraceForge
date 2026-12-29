import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { describeRateLimit, type RateLimitInfo } from './rate-limit.js';
import { geminiPacer, type RequestPacer } from './request-pacer.js';

const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

const tokenCount = z.number().int().nonnegative().optional();
const interactionSchema = z.object({
  status: z.literal('completed'),
  steps: z.array(
    z.object({
      type: z.string(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
    }),
  ),
  usage: z
    .object({
      total_input_tokens: tokenCount,
      total_output_tokens: tokenCount,
      total_thought_tokens: tokenCount,
      total_tokens: tokenCount,
    })
    .optional(),
});

export type GeminiErrorCode =
  | 'GEMINI_TIMEOUT'
  | 'GEMINI_UNREACHABLE'
  | 'GEMINI_RATE_LIMITED'
  | 'GEMINI_QUOTA_EXHAUSTED'
  | 'GEMINI_UNAVAILABLE'
  | 'GEMINI_REJECTED'
  | 'GEMINI_BAD_RESPONSE';

/**
 * Carries our own code and, for a 429, a cleaned description of the limit.
 * The original error is dropped because it may quote the API key.
 */
export class GeminiError extends Error {
  /** How long the failed request took, without the wait for a turn. Null if it was never sent. */
  latencyMs: number | null = null;

  constructor(
    readonly code: GeminiErrorCode,
    readonly providerStatus?: number,
    readonly rateLimit?: RateLimitInfo,
  ) {
    super(code);
    this.name = 'GeminiError';
  }
}

async function errorForResponse(response: Response, apiKey: string): Promise<GeminiError> {
  const { status } = response;
  if (status === 429) {
    const text = await response.text().catch(() => '');
    const rateLimit = describeRateLimit(text, response.headers.get('retry-after'), apiKey);
    const code = rateLimit.limit === 'daily' ? 'GEMINI_QUOTA_EXHAUSTED' : 'GEMINI_RATE_LIMITED';
    return new GeminiError(code, status, rateLimit);
  }
  await response.body?.cancel();
  if (status >= 500) return new GeminiError('GEMINI_UNAVAILABLE', status);
  return new GeminiError('GEMINI_REJECTED', status);
}

function toGeminiError(error: unknown): GeminiError {
  if (error instanceof GeminiError) return error;
  if (error instanceof SyntaxError) return new GeminiError('GEMINI_BAD_RESPONSE');
  const timedOut = error instanceof Error && error.name === 'TimeoutError';
  return new GeminiError(timedOut ? 'GEMINI_TIMEOUT' : 'GEMINI_UNREACHABLE');
}

/**
 * Sends one request and returns the unchecked JSON. Never logs anything.
 * Every Gemini request goes through here, so none can skip the pacer.
 */
async function postInteraction(
  apiKey: string,
  request: Record<string, unknown>,
  { pacer, signal, timeoutMs }: { pacer: RequestPacer; signal: AbortSignal; timeoutMs: number },
): Promise<{ body: unknown; latencyMs: number }> {
  let sentAt: number | null = null;
  const latency = () => (sentAt === null ? null : Math.round(performance.now() - sentAt));
  try {
    await pacer.waitForTurn(signal);
    sentAt = performance.now();
    const response = await fetch(INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      // Google keeps no copy of the conversation.
      body: JSON.stringify({ ...request, store: false }),
      // Covers the whole exchange, including reading the response, but not the wait for a turn.
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      // Following a redirect would send the API key header to another address.
      redirect: 'error',
    });
    if (!response.ok) throw await errorForResponse(response, apiKey);
    const body: unknown = await response.json();
    return { body, latencyMs: latency()! };
  } catch (error) {
    const failure = toGeminiError(error);
    failure.latencyMs = latency();
    throw failure;
  }
}

/** Only the answer. Thought steps are never read. */
function answerText(steps: z.infer<typeof interactionSchema>['steps']): string {
  return steps
    .filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content ?? [])
    .map((part) => part.text ?? '')
    .join('');
}

export interface GeminiRequest {
  apiKey: string;
  model: string;
  prompt: string;
  /** Covers the wait for a turn too. */
  timeoutMs: number;
  pacer?: RequestPacer;
}

/** Makes exactly one request, without retries, and returns the text and token usage. */
export async function generateText({
  apiKey,
  model,
  prompt,
  timeoutMs,
  pacer = geminiPacer,
}: GeminiRequest) {
  const { body } = await postInteraction(
    apiKey,
    { model, input: prompt, generation_config: { thinking_level: 'low' } },
    { pacer, signal: AbortSignal.timeout(timeoutMs), timeoutMs },
  );
  const result = interactionSchema.safeParse(body);
  if (!result.success) throw new GeminiError('GEMINI_BAD_RESPONSE');
  const { steps, usage } = result.data;
  const text = answerText(steps);
  if (text.trim() === '') throw new GeminiError('GEMINI_BAD_RESPONSE');

  return {
    text,
    usage: {
      inputTokens: usage?.total_input_tokens ?? null,
      outputTokens: usage?.total_output_tokens ?? null,
      thoughtTokens: usage?.total_thought_tokens ?? null,
      totalTokens: usage?.total_tokens ?? null,
    },
  };
}

/**
 * One step of a tool conversation, exactly as Gemini sent it.
 * Some steps hold private reasoning and signatures. Gemini needs them back unchanged,
 * so nothing else may read, change, log or show them.
 */
export type OpaqueStep = Readonly<Record<string, unknown>>;

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ModelRequest {
  instructions: string;
  conversation: readonly OpaqueStep[];
  tools: readonly { name: string; description?: string; inputSchema: object }[];
  /** Ends the request, or any wait before it, when the run is cancelled or out of time. */
  signal: AbortSignal;
  onRetry?: (retry: { error: GeminiError; waitMs: number }) => void;
}

export interface ModelReply {
  /** Append these to the conversation unchanged. */
  steps: OpaqueStep[];
  /** Tools Gemini asks us to run. Empty when it has finished. */
  calls: ToolCall[];
  text: string;
  totalTokens: number;
  /** Google's answer time for the request that succeeded, without waits and retries. */
  latencyMs: number;
}

export type AskModel = (request: ModelRequest) => Promise<ModelReply>;

const toolCallSchema = z.object({
  type: z.literal('function_call'),
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
});

const toolTurnSchema = interactionSchema.extend({
  status: z.enum(['completed', 'requires_action']),
  // Required here: without a count, the agent's token limit would silently stop working.
  usage: z.object({ total_tokens: z.number().int().nonnegative() }),
});

export const userStep = (text: string): OpaqueStep => ({
  type: 'user_input',
  content: [{ type: 'text', text }],
});

export const toolResultStep = (call: ToolCall, result: unknown): OpaqueStep => ({
  type: 'function_result',
  name: call.name,
  call_id: call.id,
  result: [{ type: 'text', text: JSON.stringify(result) }],
});

function parseToolTurn(body: unknown): Omit<ModelReply, 'latencyMs'> {
  const turn = toolTurnSchema.safeParse(body);
  if (!turn.success) throw new GeminiError('GEMINI_BAD_RESPONSE');
  // The parsed copy lacks unknown fields such as signatures, so keep the original steps.
  const { steps } = body as { steps: OpaqueStep[] };
  const calls = z
    .array(toolCallSchema)
    .safeParse(steps.filter((step) => step.type === 'function_call'));
  // Results are matched by ID, so two calls must never share one.
  if (!calls.success || new Set(calls.data.map((call) => call.id)).size !== calls.data.length) {
    throw new GeminiError('GEMINI_BAD_RESPONSE');
  }
  const text = answerText(turn.data.steps);
  // No calls means Gemini has finished, so an empty reply must not look like that.
  const finished = turn.data.status === 'completed' && text.trim() !== '';
  if (calls.data.length === 0 && !finished) throw new GeminiError('GEMINI_BAD_RESPONSE');
  return {
    steps,
    calls: calls.data.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })),
    text,
    totalTokens: turn.data.usage.total_tokens,
  };
}

export interface GeminiModelOptions {
  apiKey: string;
  model: string;
  thinkingLevel?: 'low' | 'high';
  timeoutMs?: number;
  maxOutputTokens?: number;
  /** Extra requests allowed after temporary errors, shared by the whole run. */
  maxRetries?: number;
  retryDelayMs?: number;
  /** Used when Google reports a temporary rate limit without saying how long to wait. */
  rateLimitDelayMs?: number;
  /** A longer wait is not worth it: the run stops instead. */
  maxWaitMs?: number;
  /** Shared by default. A separate one would not respect the limit of the other runs. */
  pacer?: RequestPacer;
}

/**
 * How long to wait before trying again, or null when another try makes no sense.
 * A daily quota does not come back during a run. If Google does not say which limit was
 * reached, we try again only when it says how long to wait.
 */
function waitBeforeRetry(
  error: unknown,
  earlierTries: number,
  delays: { retryDelayMs: number; rateLimitDelayMs: number; maxWaitMs: number },
): number | null {
  if (!(error instanceof GeminiError)) return null;
  const growth = 2 ** earlierTries;
  if (error.code === 'GEMINI_UNAVAILABLE') {
    return Math.min(delays.retryDelayMs * growth, delays.maxWaitMs);
  }
  if (error.code !== 'GEMINI_RATE_LIMITED' || !error.rateLimit) return null;
  const { limit, retryAfterMs } = error.rateLimit;
  if (retryAfterMs !== null) return retryAfterMs <= delays.maxWaitMs ? retryAfterMs : null;
  if (limit !== 'temporary') return null;
  return Math.min(delays.rateLimitDelayMs * growth, delays.maxWaitMs);
}

/** Creates the model for one run. Create a new one per run, because it counts retries. */
export function createGeminiModel({
  apiKey,
  model,
  thinkingLevel = 'high',
  timeoutMs = 60_000,
  maxOutputTokens = 8_192,
  maxRetries = 3,
  retryDelayMs = 1_000,
  rateLimitDelayMs = 15_000,
  maxWaitMs = 60_000,
  pacer = geminiPacer,
}: GeminiModelOptions): AskModel {
  let retriesLeft = maxRetries;

  return async ({ instructions, conversation, tools, signal, onRetry }) => {
    const request = {
      model,
      system_instruction: instructions,
      input: conversation,
      tools: tools.map(({ name, description, inputSchema }) => ({
        type: 'function',
        name,
        description,
        parameters: inputSchema,
      })),
      generation_config: { thinking_level: thinkingLevel, max_output_tokens: maxOutputTokens },
    };
    for (let earlierTries = 0; ; earlierTries += 1) {
      let answeredAfterMs: number | null = null;
      try {
        const { body, latencyMs } = await postInteraction(apiKey, request, { pacer, signal, timeoutMs });
        answeredAfterMs = latencyMs;
        return { ...parseToolTurn(body), latencyMs };
      } catch (error) {
        // An answer that we could not use also took time.
        if (error instanceof GeminiError) error.latencyMs ??= answeredAfterMs;
        const delays = { retryDelayMs, rateLimitDelayMs, maxWaitMs };
        const delay = waitBeforeRetry(error, earlierTries, delays);
        if (delay === null || retriesLeft === 0) throw error;
        retriesLeft -= 1;
        // Up to 10% longer, so runs that were refused together do not all return together.
        const waitMs = Math.ceil(delay * (1 + Math.random() / 10));
        onRetry?.({ error: error as GeminiError, waitMs });
        await wait(waitMs, undefined, { signal });
      }
    }
  };
}
