import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Config } from '../config.js';
import { GeminiError, generateText, type GeminiErrorCode } from '../llm/gemini.js';

const failures: Record<GeminiErrorCode, { status: number; message: string }> = {
  GEMINI_TIMEOUT: { status: 504, message: 'Gemini did not answer in time.' },
  GEMINI_UNREACHABLE: { status: 502, message: 'Gemini could not be reached.' },
  GEMINI_RATE_LIMITED: { status: 503, message: 'The Gemini limit was reached. Try again later.' },
  GEMINI_QUOTA_EXHAUSTED: { status: 503, message: 'The daily Gemini quota is used up.' },
  GEMINI_UNAVAILABLE: { status: 503, message: 'Gemini is unavailable. Try again later.' },
  GEMINI_REJECTED: { status: 502, message: 'Gemini refused the request. Check the key and model.' },
  GEMINI_BAD_RESPONSE: { status: 502, message: 'Gemini returned an unexpected response.' },
};

const sha256 = (value: string) => createHash('sha256').update(value).digest();

interface GeminiCheckOptions {
  timeoutMs?: number;
  maxCalls?: number;
  generate?: typeof generateText;
}

/**
 * Temporary diagnostic: makes one fixed Gemini call to prove that the host can reach it.
 *
 * While enabled, anyone on the internet can send requests to this route. The bearer token is
 * the only access control; CORS is not one. Without the right token, the answer is the same
 * 404 as for an unknown route.
 *
 * The call limit is kept in this process and resets when the server restarts. That is enough
 * for a short check, but it is not a production rate limiter.
 */
export function geminiCheck(
  token: string,
  { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model }: Pick<Config, 'GEMINI_API_KEY' | 'GEMINI_MODEL'>,
  { timeoutMs = 20_000, maxCalls = 3, generate = generateText }: GeminiCheckOptions = {},
): RequestHandler {
  // Hashing gives both values the same length, which timingSafeEqual requires.
  const expected = sha256(`Bearer ${token}`);
  let calls = 0;

  return async (req, res, next) => {
    if (!timingSafeEqual(sha256(req.get('authorization') ?? ''), expected)) return next();
    res.setHeader('Cache-Control', 'no-store');

    if (!apiKey) {
      res.status(503).json({
        error: { code: 'GEMINI_NOT_CONFIGURED', message: 'GEMINI_API_KEY is not set.' },
      });
      return;
    }
    if (calls >= maxCalls) {
      res.status(429).json({
        error: { code: 'CHECK_LIMIT_REACHED', message: 'No checks left until the server restarts.' },
      });
      return;
    }
    calls += 1;

    const startedAt = performance.now();
    const latencyMs = () => Math.round(performance.now() - startedAt);
    try {
      const prompt = 'Reply with the single word: ready';
      const { usage } = await generate({ apiKey, model, prompt, timeoutMs });
      const result = { status: 'ok', model, latencyMs: latencyMs(), usage };
      console.log('Gemini check:', JSON.stringify(result));
      res.json(result);
    } catch (error) {
      if (!(error instanceof GeminiError)) throw error;
      const { code, providerStatus } = error;
      console.error(
        'Gemini check:',
        JSON.stringify({ status: 'failed', model, latencyMs: latencyMs(), code, providerStatus }),
      );
      const { status, message } = failures[code];
      res.status(status).json({ error: { code, message } });
    }
  };
}
