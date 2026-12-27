import { z } from 'zod';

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
  | 'GEMINI_UNAVAILABLE'
  | 'GEMINI_REJECTED'
  | 'GEMINI_BAD_RESPONSE';

/** Carries only our own code. The original error is dropped because it may quote the API key. */
export class GeminiError extends Error {
  constructor(
    readonly code: GeminiErrorCode,
    readonly providerStatus?: number,
  ) {
    super(code);
    this.name = 'GeminiError';
  }
}

function errorForStatus(status: number): GeminiError {
  if (status === 429) return new GeminiError('GEMINI_RATE_LIMITED', status);
  if (status >= 500) return new GeminiError('GEMINI_UNAVAILABLE', status);
  return new GeminiError('GEMINI_REJECTED', status);
}

export interface GeminiRequest {
  apiKey: string;
  model: string;
  prompt: string;
  timeoutMs: number;
}

/** Makes exactly one request, without retries, and returns the text and token usage. */
export async function generateText({ apiKey, model, prompt, timeoutMs }: GeminiRequest) {
  let body: unknown;
  try {
    const response = await fetch(INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model,
        input: prompt,
        store: false,
        generation_config: { thinking_level: 'low' },
      }),
      // Covers the whole exchange, including reading the response.
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw errorForStatus(response.status);
    }
    body = await response.json();
  } catch (error) {
    if (error instanceof GeminiError) throw error;
    if (error instanceof SyntaxError) throw new GeminiError('GEMINI_BAD_RESPONSE');
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new GeminiError(timedOut ? 'GEMINI_TIMEOUT' : 'GEMINI_UNREACHABLE');
  }

  const result = interactionSchema.safeParse(body);
  if (!result.success) throw new GeminiError('GEMINI_BAD_RESPONSE');
  const { steps, usage } = result.data;
  const text = steps
    .filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content ?? [])
    .map((part) => part.text ?? '')
    .join('');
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
