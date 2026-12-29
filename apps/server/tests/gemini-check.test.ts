import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApi } from '../src/api/app.js';
import { geminiCheck } from '../src/api/gemini-check.js';
import { loadConfig } from '../src/config.js';
import { GeminiError, generateText } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import { useFakeApi } from './helpers.js';

const TOKEN = 'test-token-that-is-longer-than-32-chars';
const API_KEY = 'fake-key-for-tests';
const MODEL = 'gemini-test';
const usage = { inputTokens: 8, outputTokens: 1, thoughtTokens: 0, totalTokens: 9 };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function silenceLogs() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  return () => JSON.stringify([...log.mock.calls, ...error.mock.calls]);
}

async function useCheck({ enabled = true, apiKey = API_KEY, maxCalls = 3 } = {}) {
  const generate = vi.fn<typeof generateText>(async () => ({ text: 'ready', usage }));
  const check = geminiCheck(
    TOKEN,
    { GEMINI_API_KEY: apiKey, GEMINI_MODEL: MODEL },
    { generate, maxCalls },
  );
  const api = createApi({ WEB_ORIGIN: 'https://a.example' }, undefined, enabled ? check : undefined);
  const server = api.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/internal/gemini-check`;
  const post = (authorization = `Bearer ${TOKEN}`) =>
    fetch(url, { method: 'POST', headers: { authorization } });
  return { generate, post, url };
}

describe('protected Gemini check', () => {
  it('does not exist unless it is turned on', async () => {
    const { generate, post } = await useCheck({ enabled: false });
    expect((await post()).status).toBe(404);
    expect(generate).not.toHaveBeenCalled();
  });

  it('looks like an unknown route without the right token', async () => {
    const { generate, post, url } = await useCheck();
    const unknown = await (await fetch(`${url}-unknown`, { method: 'POST' })).text();
    for (const authorization of ['', 'Bearer wrong', TOKEN, `Bearer ${TOKEN}x`]) {
      const response = await post(authorization);
      expect(response.status, authorization).toBe(404);
      expect(await response.text()).toBe(unknown);
    }
    expect((await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
    expect(generate).not.toHaveBeenCalled();
  });

  it('returns and logs latency and tokens, but no secrets', async () => {
    const logs = silenceLogs();
    const { generate, post } = await useCheck();
    const text = await (await post()).text();
    expect(JSON.parse(text)).toEqual({
      status: 'ok',
      model: MODEL,
      latencyMs: expect.any(Number),
      usage,
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(logs()).toContain('latencyMs');
    expect(text + logs()).not.toContain(API_KEY);
    expect(text + logs()).not.toContain(TOKEN);
  });

  it('explains a missing key without calling Gemini', async () => {
    const { generate, post } = await useCheck({ apiKey: '' });
    const response = await post();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'GEMINI_NOT_CONFIGURED' } });
    expect(generate).not.toHaveBeenCalled();
  });

  it('stops after the allowed number of calls, including failed ones', async () => {
    silenceLogs();
    const { generate, post } = await useCheck({ maxCalls: 1 });
    generate.mockRejectedValueOnce(new GeminiError('GEMINI_TIMEOUT'));
    expect((await post()).status).toBe(504);
    expect((await post()).status).toBe(429);
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe('Gemini request', () => {
  const call = (timeoutMs = 1000) =>
    generateText({ apiKey: API_KEY, model: MODEL, prompt: 'hi', timeoutMs, pacer: new RequestPacer(0) });
  const respond = (body: unknown, status = 200) =>
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status }));

  it('sends one request in the documented format', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await call().catch(() => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(init).toMatchObject({ method: 'POST', headers: { 'x-goog-api-key': API_KEY } });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: MODEL,
      input: 'hi',
      store: false,
      generation_config: { thinking_level: 'low' },
    });
  });

  it('returns the text and token usage', async () => {
    respond({
      status: 'completed',
      steps: [
        { type: 'thought', signature: 'x' },
        { type: 'model_output', content: [{ type: 'text', text: 'ready' }] },
      ],
      usage: { total_input_tokens: 8, total_output_tokens: 1, total_thought_tokens: 0, total_tokens: 9 },
    });
    expect(await call()).toEqual({ text: 'ready', usage });
  });

  it.each([
    [400, 'GEMINI_REJECTED'],
    [404, 'GEMINI_REJECTED'],
    [503, 'GEMINI_UNAVAILABLE'],
  ])('turns provider status %i into %s without provider text', async (status, code) => {
    respond({ error: { message: 'private provider detail' } }, status);
    const error = await call().catch((e: unknown) => e);
    expect(error).toMatchObject({ code, providerStatus: status, message: code });
    expect(JSON.stringify(error)).not.toContain('private provider detail');
  });

  it('keeps a cleaned message for a rate limit, but the public check never shows it', async () => {
    respond({ error: { code: 'quota_exceeded', message: `Daily quota used, key ${API_KEY}` } }, 429);
    const error = await call().catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'GEMINI_QUOTA_EXHAUSTED',
      rateLimit: { limit: 'daily', providerMessage: 'Daily quota used, key [removed]' },
    });

    const logs = silenceLogs();
    vi.unstubAllGlobals();
    const { generate, post } = await useCheck();
    generate.mockRejectedValueOnce(error);
    const response = await post();
    const text = await response.text();
    expect(response.status).toBe(503);
    expect(text).toContain('GEMINI_QUOTA_EXHAUSTED');
    expect(text + logs()).not.toContain('Daily quota used');
  });

  it.each([[{}], [{ status: 'completed', steps: [] }], [{ status: 'failed', steps: [] }]])(
    'refuses the unexpected response %j',
    async (body) => {
      respond(body);
      await expect(call()).rejects.toMatchObject({ code: 'GEMINI_BAD_RESPONSE' });
    },
  );

  it('does not follow a redirect, so the API key goes nowhere else', async () => {
    const seen: unknown[] = [];
    const other = await useFakeApi((req, res) => {
      seen.push(req.headers['x-goog-api-key']);
      res.end('{}');
    });
    const google = await useFakeApi((_req, res) => {
      res.writeHead(307, { location: other }).end();
    });
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => realFetch(google, init));
    await expect(call(5_000)).rejects.toMatchObject({ code: 'GEMINI_UNREACHABLE' });
    expect(seen).toEqual([]);
  });

  it('gives up after the timeout', async () => {
    vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      }),
    );
    await expect(call(20)).rejects.toMatchObject({ code: 'GEMINI_TIMEOUT' });
  });

  it('drops network errors that quote the API key', async () => {
    // A real fetch refuses this key before connecting and repeats it in the error message.
    const apiKey = 'bad\nkey';
    const request = generateText({ apiKey, model: MODEL, prompt: 'hi', timeoutMs: 1000 });
    const error = await request.catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'GEMINI_UNREACHABLE', message: 'GEMINI_UNREACHABLE' });
    expect(error).not.toHaveProperty('cause');
  });
});

describe('Gemini settings', () => {
  it('treats blank secrets as missing', () => {
    const config = loadConfig({ GEMINI_API_KEY: ' ', GEMINI_CHECK_TOKEN: '' });
    expect(config.GEMINI_API_KEY).toBeUndefined();
    expect(config.GEMINI_CHECK_TOKEN).toBeUndefined();
  });

  it('refuses a short token without repeating it', () => {
    expect(() => loadConfig({ GEMINI_CHECK_TOKEN: 'short-secret' })).toThrow('at least 32');
    expect(() => loadConfig({ GEMINI_CHECK_TOKEN: 'short-secret' })).not.toThrow('short-secret');
  });

  it('refuses a model name that is not a Gemini model', () => {
    expect(() => loadConfig({ GEMINI_MODEL: 'https://x.example' })).toThrow('GEMINI_MODEL');
  });
});
