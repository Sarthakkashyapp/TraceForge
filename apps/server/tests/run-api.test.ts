import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApi } from '../src/api/app.js';
import { runRoutes, type RunRoutesOptions } from '../src/api/runs.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { createGeminiModel } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import { RunManager, type RunManagerOptions } from '../src/runs/run-manager.js';
import { InMemoryRunStore } from '../src/store/in-memory-run-store.js';
import type { StoredEvent } from '../src/store/run-store.js';
import { planReply } from './approved-run.js';
import { FAKE_KEY, PRIVATE_THOUGHT, useFakeGemini, type FakeReply } from './fake-gemini.js';
import { createOrder, listProducts, payOrder, refund } from './helpers.js';

const WEB_ORIGIN = 'https://traceforge.example';
const refundTwice: FakeReply = {
  calls: [createOrder, payOrder, refund(400), refund(700)].map((step) => ['execute_request', step]),
};
const minimize: FakeReply = { calls: [['minimize_failure', { ruleId: REFUND_WITHIN_PAYMENT.id }]] };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Options = Partial<Pick<RunManagerOptions, 'limits' | 'maxActiveRuns' | 'maxStartsPerHour' | 'log'>> &
  Partial<Pick<RunRoutesOptions, 'keepAliveMs' | 'maxOpenStreams'>> & { withoutKey?: boolean };

/** The real API over HTTP with a fake Gemini. */
async function useRunApi(replies: FakeReply[] = [], options: Options = {}) {
  const gemini = useFakeGemini(replies);
  const store = new InMemoryRunStore();
  const { keepAliveMs, maxOpenStreams, withoutKey, ...managerOptions } = options;
  const shops = { started: 0 };
  const manager = withoutKey
    ? null
    : new RunManager({
        store,
        createModel: () =>
          createGeminiModel({ apiKey: FAKE_KEY, model: 'gemini-test', pacer: new RequestPacer(0), retryDelayMs: 1 }),
        startShop: (bugs) => {
          shops.started += 1;
          return startSandbox(bugs);
        },
        ...managerOptions,
      });
  const runs = runRoutes({ manager, store, keepAliveMs, maxOpenStreams });
  const server = createApi({ WEB_ORIGIN }, undefined, undefined, runs).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/runs`;

  const call = async (path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      ...(body !== undefined && {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const start = async (duplicateRefund = true): Promise<string> => {
    const response = await call('', { duplicateRefund });
    expect(response.status).toBe(202);
    return response.body.id;
  };
  const waitFor = (id: string, status: string) =>
    vi.waitFor(async () => {
      const { body } = await call(`/${id}`);
      expect(body.status).toBe(status);
      return body;
    });
  const answer = async (id: string, decision: string) => {
    const { approval } = await waitFor(id, 'waiting_for_approval');
    const { approvalId, fingerprint } = approval;
    return call(`/${id}/approval`, { approvalId, fingerprint, decision });
  };
  return { url, call, start, waitFor, answer, store, manager, shops, ...gemini };
}

/** Reads a stream like a browser, until it ends or has shown enough. */
async function readEvents(url: string, { after, stopAfter = Infinity }: { after?: number; stopAfter?: number } = {}) {
  const controller = new AbortController();
  const response = await fetch(url, {
    signal: controller.signal,
    headers: after === undefined ? {} : { 'Last-Event-ID': String(after) },
  });
  const events: StoredEvent[] = [];
  let text = '';
  if (response.status === 200) {
    const decoder = new TextDecoder();
    for await (const chunk of response.body!) {
      text += decoder.decode(chunk, { stream: true });
      const blocks = text.split('\n\n');
      events.length = 0;
      for (const block of blocks.slice(0, -1)) {
        const match = /^id: (\d+)\ndata: (.*)$/s.exec(block);
        if (!match) continue;
        const entry = JSON.parse(match[2]!) as StoredEvent;
        expect(entry.number).toBe(Number(match[1]));
        events.push(entry);
      }
      if (events.length >= stopAfter) break;
    }
  }
  controller.abort();
  return { status: response.status, headers: response.headers, events, text };
}

describe('a run over HTTP', () => {
  it('starts, streams, waits for approval, and reports the proved bug', async () => {
    const { url, call, start, answer, waitFor, shops, requests } = await useRunApi([planReply(), refundTwice, minimize]);
    const id = await start();
    const stream = readEvents(`${url}/${id}/events`);
    expect((await call(`/${id}/report`)).status).toBe(409);
    const waiting = await waitFor(id, 'waiting_for_approval');
    expect(waiting).toMatchObject({ bugs: { duplicateRefund: true }, approval: { status: 'pending' }, report: null });
    expect(shops.started).toBe(0);

    expect(await answer(id, 'approve')).toEqual({ status: 200, body: { status: 'approved' } });
    const { events, headers } = await stream;
    expect(headers.get('content-type')).toBe('text/event-stream');
    expect(headers.get('access-control-allow-origin')).toBe(WEB_ORIGIN);
    expect(events.map(({ number }) => number)).toEqual(events.map((_, index) => index + 1));
    expect(events.at(-1)!.event).toEqual({ type: 'run_finished', status: 'completed', outcome: 'bug_verified' });
    // The live timeline shows what was really sent and answered.
    const tools = events.flatMap(({ event }) => (event.type === 'tool' ? [event] : []));
    expect(tools[3]).toMatchObject({
      name: 'execute_request',
      operationId: 'createRefund',
      result: '201',
      ok: true,
      exchange: { actor: 'userA', request: { method: 'POST', body: { amount: 700 } }, response: { status: 201 } },
    });
    expect(tools[4]).toMatchObject({ name: 'minimize_failure', result: 'verified' });

    const run = await waitFor(id, 'completed');
    expect(run.report.findings[0].proof.verification).toMatchObject({ reproduced: 3, separateCopies: 3 });
    expect((await call(`/${id}/report`)).body).toEqual(run.report);
    const everything = JSON.stringify([events, run]);
    for (const secret of [FAKE_KEY, PRIVATE_THOUGHT, '127.0.0.1', 'sbx_']) expect(everything).not.toContain(secret);
    expect(JSON.stringify(requests)).not.toContain('duplicateRefund');
  });

  it('shows the limits in words, and which steps were not needed', async () => {
    const withExtra: FakeReply = {
      calls: [listProducts, createOrder, payOrder, refund(400), refund(700)].map((step) => ['execute_request', step]),
    };
    const { start, answer, waitFor } = await useRunApi([planReply(), withExtra, minimize]);
    const id = await start();
    const waiting = await waitFor(id, 'waiting_for_approval');
    expect(waiting.limitTexts).toContain('Whole run, testing and all repeats together: at most 300 requests.');
    await answer(id, 'approve');
    const { proof } = (await waitFor(id, 'completed')).report.findings[0];
    expect(proof.removals).toEqual([
      { step: 1, operationId: 'listProducts', outcome: 'reproduced' },
      { step: 2, operationId: 'createOrder', outcome: 'not_reproduced' },
      { step: 3, operationId: 'createPayment', outcome: 'not_reproduced' },
      { step: 4, operationId: 'createRefund', outcome: 'not_reproduced' },
      { step: 5, operationId: 'createRefund', outcome: 'not_reproduced' },
    ]);
    expect(proof.steps.map(({ step }: { step: number }) => step)).toEqual([2, 3, 4, 5]);
  });

  it('reports no bug when the bug is off', async () => {
    const { start, answer, waitFor } = await useRunApi([planReply(), refundTwice, 'Done.']);
    const id = await start(false);
    await answer(id, 'approve');
    expect((await waitFor(id, 'completed')).report).toMatchObject({ outcome: 'no_violation_found', findings: [] });
  });

  it('rejects a plan without starting a shop, and ignores a second answer', async () => {
    const { call, start, answer, waitFor, shops } = await useRunApi([planReply()]);
    const id = await start();
    expect((await answer(id, 'reject')).body).toEqual({ status: 'rejected' });
    const { approval, report } = await waitFor(id, 'completed');
    expect(report).toMatchObject({ outcome: 'inconclusive', stopReason: 'plan_rejected' });
    const { approvalId, fingerprint } = approval;
    expect(await call(`/${id}/approval`, { approvalId, fingerprint, decision: 'approve' })).toMatchObject({
      status: 409,
      body: { error: { code: 'RUN_NOT_ACTIVE' } },
    });
    expect(shops.started).toBe(0);
  });

  it('ends when nobody answers in time', async () => {
    const { start, waitFor, shops } = await useRunApi([planReply()], { limits: { approvalTtlMs: 150 } });
    const id = await start();
    expect(await waitFor(id, 'completed')).toMatchObject({
      approval: { status: 'expired' },
      report: { stopReason: 'approval_expired' },
    });
    expect(shops.started).toBe(0);
  });

  it.each([true, false])('cancels a run (while waiting for approval: %s)', async (whileWaiting) => {
    const { call, start, answer, waitFor } = await useRunApi(whileWaiting ? [planReply()] : [planReply(), 'HANG']);
    const id = await start();
    if (whileWaiting) await waitFor(id, 'waiting_for_approval');
    else {
      await answer(id, 'approve');
      await waitFor(id, 'running');
    }
    expect(await call(`/${id}/cancel`, {})).toEqual({ status: 202, body: { status: 'cancelling' } });
    expect((await waitFor(id, 'cancelled')).report.outcome).toBe('inconclusive');
    expect(await call(`/${id}/cancel`, {})).toMatchObject({ status: 409, body: { error: { code: 'RUN_NOT_ACTIVE' } } });
  });
});

describe('live events', () => {
  it('arrive while the run is still going, not all at the end', async () => {
    const { url, start, answer, waitFor, manager } = await useRunApi([planReply(), refundTwice, 'HANG']);
    const id = await start();
    // The stream is open before most events exist. Gemini then never answers, so the run cannot end.
    const stream = readEvents(`${url}/${id}/events`, { stopAfter: 8 });
    await answer(id, 'approve');
    expect((await stream).events.map(({ event }) => event.type)).toEqual([
      'decision', 'approval_requested', 'approval_decided', 'decision', 'tool', 'tool', 'tool', 'tool',
    ]);
    expect(manager!.isActive(id)).toBe(true);
    manager!.cancel(id);
    await waitFor(id, 'cancelled');
  });

  it('are not lost when they are saved during a slow read', async () => {
    const { url, start, waitFor, manager, store } = await useRunApi([planReply()]);
    const id = await start();
    await waitFor(id, 'waiting_for_approval');
    const listEvents = store.listEvents.bind(store);
    vi.spyOn(store, 'listEvents').mockImplementation(async (...args) => {
      const events = await listEvents(...args);
      await new Promise((resolve) => setTimeout(resolve, 150));
      return events;
    });
    const stream = readEvents(`${url}/${id}/events`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    manager!.cancel(id);
    const { events } = await stream;
    expect(events.map(({ number }) => number)).toEqual(events.map((_, index) => index + 1));
    expect(events.at(-1)!.event.type).toBe('run_finished');
  });
});

describe('reconnecting', () => {
  it('sends exactly the missed events, then continues live', async () => {
    const { url, start, answer, waitFor } = await useRunApi([planReply(), refundTwice, minimize]);
    const id = await start();
    await waitFor(id, 'waiting_for_approval');
    const first = await readEvents(`${url}/${id}/events`, { stopAfter: 1 });
    const last = first.events[0]!.number;
    const rest = readEvents(`${url}/${id}/events`, { after: last });
    await answer(id, 'approve');
    const { events } = await rest;
    expect(events[0]!.number).toBe(last + 1);
    expect(events.map(({ number }) => number)).toEqual(events.map((_, index) => last + 1 + index));
    expect(events.at(-1)!.event.type).toBe('run_finished');

    // After the end: everything again for a new page, and "stop asking" for one that saw it all.
    const again = await readEvents(`${url}/${id}/events`);
    expect(again.events).toHaveLength(events.length + last);
    expect((await readEvents(`${url}/${id}/events`, { after: events.at(-1)!.number })).status).toBe(204);
  });

  it.each(['abc', '-5', '1.5', 'NaN'])('starts from the beginning after a bad ID (%s)', async (value) => {
    const { url, start, answer, waitFor } = await useRunApi([planReply()]);
    const id = await start();
    await answer(id, 'reject');
    await waitFor(id, 'completed');
    const response = await fetch(`${url}/${id}/events`, { headers: { 'Last-Event-ID': value } });
    expect(await response.text()).toMatch(/^id: 1\n/);
  });

  it('keeps a silent stream open and limits the number of streams', async () => {
    const { url, start, waitFor, manager } = await useRunApi([planReply()], { keepAliveMs: 20, maxOpenStreams: 1 });
    const id = await start();
    await waitFor(id, 'waiting_for_approval');
    const stream = readEvents(`${url}/${id}/events`);
    await vi.waitFor(async () => expect((await fetch(`${url}/${id}/events`)).status).toBe(503));
    await new Promise((resolve) => setTimeout(resolve, 80));
    manager!.cancel(id);
    const { text, events } = await stream;
    expect(text).toContain(': keep-alive\n\n');
    expect(events.at(-1)!.event).toMatchObject({ type: 'run_finished', status: 'cancelled' });
    // The place is free again.
    await vi.waitFor(async () => expect((await readEvents(`${url}/${id}/events`)).status).toBe(200));
  });

  it('ends the stream when the result cannot be saved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url, start, waitFor, manager, store } = await useRunApi([planReply()]);
    vi.spyOn(store, 'finishRun').mockRejectedValue(new Error('no database'));
    const id = await start();
    await waitFor(id, 'waiting_for_approval');
    const stream = readEvents(`${url}/${id}/events`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager!.cancel(id);
    expect((await stream).events.map(({ event }) => event.type)).not.toContain('run_finished');
  });
});

describe('invalid and unwelcome requests', () => {
  it.each([undefined, {}, { duplicateRefund: 'yes' }, { duplicateRefund: true, maxRequests: 999 }, [], 'not json'])(
    'does not start a run for %j',
    async (body) => {
      const { call, requests, url } = await useRunApi();
      const response =
        body === undefined
          ? await fetch(url, { method: 'POST' }).then(async (r) => ({ status: r.status, body: await r.json() }))
          : await call('', body);
      expect(response).toMatchObject({ status: 400, body: { error: { code: 'INVALID_BODY' } } });
      expect(requests).toHaveLength(0);
    },
  );

  it('does not accept a form from another website', async () => {
    const { url, requests } = await useRunApi();
    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
      const body = '{"duplicateRefund":true}';
      expect((await fetch(url, { method: 'POST', headers: { 'Content-Type': type }, body })).status).toBe(400);
    }
    expect(requests).toHaveLength(0);
  });

  it('allows only our website to send JSON from a browser', async () => {
    const { url } = await useRunApi();
    const response = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://other.example' } });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(WEB_ORIGIN);
    expect(response.headers.get('access-control-allow-headers')).toBe('Content-Type');
  });

  it('refuses a body that is too long', async () => {
    const { call } = await useRunApi();
    expect((await call('', { duplicateRefund: true, note: 'x'.repeat(20_000) })).status).toBe(413);
  });

  it.each<[string, (approval: Record<string, string>) => unknown, number, string]>([
    ['another fingerprint', (a) => ({ ...a, fingerprint: 'x' }), 409, 'PLAN_CHANGED'],
    ['another approval', (a) => ({ ...a, approvalId: 'x' }), 409, 'WRONG_APPROVAL'],
    ['an unknown decision', (a) => ({ ...a, decision: 'yes' }), 400, 'INVALID_DECISION'],
    ['extra limits', (a) => ({ ...a, limits: { maxRequests: 999 } }), 400, 'INVALID_DECISION'],
    ['no body', () => ({}), 400, 'INVALID_DECISION'],
  ])('refuses an approval with %s, and keeps waiting', async (_name, change, status, code) => {
    const { call, start, waitFor, shops } = await useRunApi([planReply()]);
    const id = await start();
    const { approval } = await waitFor(id, 'waiting_for_approval');
    const { approvalId, fingerprint } = approval;
    const response = await call(`/${id}/approval`, change({ approvalId, fingerprint, decision: 'approve' }));
    expect(response).toMatchObject({ status, body: { error: { code } } });
    expect((await call(`/${id}`)).body.status).toBe('waiting_for_approval');
    expect(shops.started).toBe(0);
  });

  it('uses the run in the address, whatever the body says', async () => {
    const { call, start, waitFor } = await useRunApi([planReply(), planReply()]);
    const first = await start();
    const { approval } = await waitFor(first, 'waiting_for_approval');
    const second = await start();
    await waitFor(second, 'waiting_for_approval');
    const { approvalId, fingerprint } = approval;
    const body = { runId: first, approvalId, fingerprint, decision: 'approve' };
    expect(await call(`/${second}/approval`, body)).toMatchObject({ body: { error: { code: 'WRONG_APPROVAL' } } });
    expect((await call(`/${first}`)).body.status).toBe('waiting_for_approval');
    // The other way round, a wrong run in the body does not matter.
    expect((await call(`/${first}/approval`, { ...body, runId: second, decision: 'reject' })).status).toBe(200);
  });

  it('answers 404 for unknown runs and never lists runs', async () => {
    const { call, url, start } = await useRunApi([planReply()]);
    await start();
    const unknown = 'run_00000000-0000-0000-0000-000000000000';
    for (const id of [unknown, 'nope', 'run_%2e%2e', '__proto__']) {
      for (const [path, body] of [['', undefined], ['/report', undefined], ['/events', undefined], ['/cancel', {}], ['/approval', {}]] as const) {
        expect((await call(`/${id}${path}`, body)).status, id + path).toBe(404);
      }
    }
    expect((await fetch(url)).status).toBe(404);
  });

  it('says so when no Gemini key is set', async () => {
    const { call } = await useRunApi([], { withoutKey: true });
    expect(await call('', { duplicateRefund: true })).toMatchObject({
      status: 503,
      body: { error: { code: 'GEMINI_NOT_CONFIGURED' } },
    });
  });
});

describe('public limits', () => {
  it('refuses a run over the active limit, also for parallel requests, and frees the place', async () => {
    const { call, waitFor, manager, store } = await useRunApi([planReply(), planReply(), planReply()], { maxActiveRuns: 2 });
    const createRun = store.createRun.bind(store);
    vi.spyOn(store, 'createRun').mockImplementation(async (run) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return createRun(run);
    });
    const responses = await Promise.all([1, 2, 3].map(() => call('', { duplicateRefund: true })));
    expect(responses.map(({ status }) => status).sort()).toEqual([202, 202, 429]);
    const { id } = responses.find(({ status }) => status === 202)!.body;
    manager!.cancel(id);
    await waitFor(id, 'cancelled');
    expect((await call('', { duplicateRefund: true })).status).toBe(202);
  });

  it('limits the starts per hour', async () => {
    const { call, start, manager, waitFor } = await useRunApi([planReply()], { maxStartsPerHour: 1 });
    const id = await start();
    manager!.cancel(id);
    await waitFor(id, 'cancelled');
    expect(await call('', { duplicateRefund: true })).toMatchObject({
      status: 429,
      body: { error: { code: 'TOO_MANY_STARTS' } },
    });
    const later = Date.now() + 3_600_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect((await call('', { duplicateRefund: true })).status).toBe(202);
  });
});

describe('observability', () => {
  it('counts model time, tokens, retries, tool time and errors, and logs one line without content', async () => {
    const lines: string[] = [];
    const wrong: FakeReply = { calls: [['execute_request', { operationId: 'nope' }]] };
    const { start, answer, waitFor } = await useRunApi([planReply(), 503, refundTwice, wrong, minimize], {
      log: (line) => lines.push(line),
    });
    const id = await start();
    await answer(id, 'approve');
    const { metrics, report } = await waitFor(id, 'completed');
    // Four answers and one failed try. The plan reply costs no tokens in the tests.
    expect(metrics.model).toMatchObject({ count: 5, tokens: 300, failures: 1, retries: 1 });
    expect(metrics.model.retryWaitMs).toBeGreaterThan(0);
    expect(metrics.model.maxMs).toBeGreaterThanOrEqual(metrics.model.averageMs);
    expect(metrics.tools).toMatchObject({ count: 6, failures: 1 });
    expect(metrics.tools.maxMs).toBeGreaterThan(0);
    expect(metrics.errors).toEqual({ GEMINI_UNAVAILABLE: 1, INVALID_INPUT: 1 });
    expect(report.usage.totalTokens).toBe(300);

    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(JSON.parse(lines[0]!)).toEqual({ run: id, status: 'completed', errorCode: null, stopReason: 'proof_verified', ...metrics });
  });

  it('shows a failed model call and a proof that code started', async () => {
    const { start, answer, waitFor, store } = await useRunApi([planReply(), refundTwice, 400]);
    const id = await start();
    await answer(id, 'approve');
    const { metrics } = await waitFor(id, 'failed');
    expect(metrics.model).toMatchObject({ count: 3, failures: 1, retries: 0 });
    expect(metrics.errors).toEqual({ GEMINI_REJECTED: 1 });
    const events = (await store.listEvents(id)).map(({ event }) => event);
    expect(events.find(({ type }) => type === 'model_failed')).toMatchObject({
      errorCode: 'GEMINI_REJECTED',
      latencyMs: expect.any(Number),
    });
    const proof = events.findIndex(({ type }) => type === 'fallback_proof');
    expect(events[proof + 1]).toMatchObject({ type: 'tool', name: 'minimize_failure', result: 'verified', ok: true });
  });

  it('counts the time of an answer that could not be used', async () => {
    const { start, waitFor } = await useRunApi([{ exactBody: { status: 'completed', steps: [], usage: { total_tokens: 5 } } }]);
    const { metrics } = await waitFor(await start(), 'failed');
    expect(metrics.model).toMatchObject({ count: 1, failures: 1 });
    expect(metrics.errors).toEqual({ GEMINI_BAD_RESPONSE: 1 });
  });
});
