import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createApi } from '../src/api/app.js';
import { streamCheck } from '../src/api/stream-check.js';
import { loadConfig } from '../src/config.js';
import { buildOpenApiDocument } from '../src/contracts/openapi.js';

const WEB_ORIGIN = 'https://traceforge.example';

async function useApi(stream = streamCheck({ ticks: 3, intervalMs: 10 })) {
  const server = createApi({ WEB_ORIGIN }, stream).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('public API', () => {
  it('reports that it is healthy', async () => {
    const response = await fetch(`${await useApi()}/api/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('serves the shop specification', async () => {
    const response = await fetch(`${await useApi()}/api/specification`);
    expect(await response.json()).toEqual(JSON.parse(JSON.stringify(buildOpenApiDocument())));
  });

  it('allows only our website, even when another site asks', async () => {
    const response = await fetch(`${await useApi()}/api/health`, {
      headers: { Origin: 'https://other.example' },
    });
    expect(response.headers.get('access-control-allow-origin')).toBe(WEB_ORIGIN);
  });

  it('does not expose the mock shop', async () => {
    const url = await useApi();
    for (const path of ['/products', '/orders', '/api/products']) {
      expect((await fetch(url + path)).status, path).toBe(404);
    }
  });
});

describe('stream check', () => {
  it('sends numbered events and then ends', async () => {
    const response = await fetch(`${await useApi()}/api/stream-check`);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const text = await response.text();
    expect(text.match(/^id: \d+$/gm)).toEqual(['id: 1', 'id: 2', 'id: 3']);
    expect(text.endsWith('event: done\ndata: {}\n\n')).toBe(true);
  });

  it('limits open streams and frees the place when a browser leaves', async () => {
    const url = await useApi(streamCheck({ ticks: 1000, intervalMs: 10, maxOpen: 1 }));
    const browser = new AbortController();
    await fetch(`${url}/api/stream-check`, { signal: browser.signal });
    expect((await fetch(`${url}/api/stream-check`)).status).toBe(503);

    browser.abort();
    await expect
      .poll(async () => {
        const retry = new AbortController();
        const { status } = await fetch(`${url}/api/stream-check`, { signal: retry.signal });
        retry.abort();
        return status;
      })
      .toBe(200);
  });
});

describe('settings', () => {
  it('has local defaults and removes a trailing slash from the website address', () => {
    expect(loadConfig({})).toEqual({
      RENDER: false,
      PORT: 4000,
      WEB_ORIGIN: 'http://localhost:3000',
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
    });
    expect(loadConfig({ WEB_ORIGIN: 'https://a.example/' }).WEB_ORIGIN).toBe('https://a.example');
  });

  it('needs a database on Render, and never repeats its address in an error', () => {
    expect(() => loadConfig({ RENDER: 'true' })).toThrow('Must be set on Render');
    expect(() => loadConfig({ RENDER: 'true', DATABASE_URL: ' ' })).toThrow('Must be set on Render');
    let message = '';
    try {
      loadConfig({ DATABASE_URL: 'https://user:secret-password@db.example' });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('Must start with postgresql://');
    expect(message).not.toContain('secret-password');
  });

  it.each([{ PORT: 'abc' }, { PORT: '0' }, { WEB_ORIGIN: '*' }, { WEB_ORIGIN: 'javascript:1' }])(
    'refuses %j',
    (env) => {
      expect(() => loadConfig(env)).toThrow('Invalid environment settings');
    },
  );
});
