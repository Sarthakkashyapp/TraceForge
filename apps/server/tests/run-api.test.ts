import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApi } from '../src/api/app.js';
import { requireUser } from '../src/api/auth.js';
import { runRoutes, type RunRoutesOptions } from '../src/api/runs.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { createGeminiModel } from '../src/llm/gemini.js';
import { RequestPacer } from '../src/llm/request-pacer.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import { RunManager, type RunManagerOptions } from '../src/runs/run-manager.js';
import { BudgetedPacer } from '../src/runs/start-limits.js';
import { InMemoryRunStore } from '../src/store/in-memory-run-store.js';
import type { StoredEvent } from '../src/store/run-store.js';
import { InMemoryUsageLedger } from '../src/store/usage-ledger.js';
import { planReply } from './approved-run.js';
import { createToken, TEST_JWT_KEY } from './clerk-tokens.js';
import { FAKE_KEY, PRIVATE_THOUGHT, useFakeGemini, type FakeReply } from './fake-gemini.js';
import { createOrder, listProducts, payOrder, refund } from './helpers.js';

const WEB_ORIGIN = 'https://traceforge.example';
const refundTwice: FakeReply = {
  calls: [createOrder, payOrder, refund(400), refund(700)].map((step) => ['execute_request', step]),
};
const minimize: FakeReply = { calls: [['minimize_failure', { ruleId: REFUND_WITHIN_PAYMENT.id }]] };

const signedIn = (userId = 'user_1') => ({ Authorization: `Bearer ${createToken(userId, WEB_ORIGIN)}` });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Options = Partial<Pick<RunManagerOptions, 'limits' | 'startLimits' | 'saveRetryDelaysMs' | 'log'>> &
  Partial<Pick<RunRoutesOptions, 'keepAliveMs' | 'maxOpenStreams' | 'maxStreamMs' | 'behindCloudflare'>> & { withoutKey?: boolean };

/** The real API over HTTP with a fake Gemini. */
async function useRunApi(replies: FakeReply[] = [], options: Options = {}) {
  const gemini = useFakeGemini(replies);
  const store = new InMemoryRunStore();
  const { keepAliveMs, maxOpenStreams, maxStreamMs, behindCloudflare, withoutKey, ...managerOptions } = options;
  const shops = { started: 0 };
  const ledger = new InMemoryUsageLedger();
  const manager = withoutKey
    ? null
    : new RunManager({
        store,
        ledger,
        createModel: (caller) =>
          createGeminiModel({
            apiKey: FAKE_KEY,
            model: 'gemini-test',
            pacer: new BudgetedPacer({ ledger, caller, shared: new RequestPacer(0) }),
            retryDelayMs: 1,
          }),
        startShop: (bugs) => {
          shops.started += 1;
          return startSandbox(bugs);
        },
        ...managerOptions,
      });
  const runs = runRoutes({
    requireUser: requireUser({ jwtKey: TEST_JWT_KEY, webOrigin: WEB_ORIGIN }),
    manager,
    store,
    behindCloudflare,
    keepAliveMs,
    maxOpenStreams,
    maxStreamMs,
  });
  const server = createApi({ WEB_ORIGIN }, undefined, undefined, runs).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/runs`;

  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, {
      headers: signedIn(),
      ...(body !== undefined && {
        method: 'POST',
        headers: { ...signedIn(), 'Content-Type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    });
    const text = await response.text();
    const retryAfter = response.headers.get('retry-after');
    return { status: response.status, body: text ? JSON.parse(text) : null, ...(retryAfter && { retryAfter }) };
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
  return { url, call, start, waitFor, answer, store, ledger, manager, shops, ...gemini };
}

/** Reads a stream like a browser, until it ends or has shown enough. */
async function readEvents(url: string, { after, stopAfter = Infinity }: { after?: number; stopAfter?: number } = {}) {
  const controller = new AbortController();
  const response = await fetch(url, {
    signal: controller.signal,
    headers: { ...signedIn(), ...(after !== undefined && { 'Last-Event-ID': String(after) }) },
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
    const response = await fetch(`${url}/${id}/events`, { headers: { ...signedIn(), 'Last-Event-ID': value } });
    expect(await response.text()).toMatch(/^id: 1\n/);
  });

  it('keeps a silent stream open and limits the number of streams', async () => {
    const { url, start, waitFor, manager } = await useRunApi([planReply()], { keepAliveMs: 20, maxOpenStreams: 1 });
    const id = await start();
    await waitFor(id, 'waiting_for_approval');
    const stream = readEvents(`${url}/${id}/events`);
    await vi.waitFor(async () => expect((await fetch(`${url}/${id}/events`, { headers: signedIn() })).status).toBe(503));
    await new Promise((resolve) => setTimeout(resolve, 80));
    manager!.cancel(id);
    const { text, events } = await stream;
    expect(text).toContain(': keep-alive\n\n');
    expect(events.at(-1)!.event).toMatchObject({ type: 'run_finished', status: 'cancelled' });
    // The place is free again.
    await vi.waitFor(async () => expect((await readEvents(`${url}/${id}/events`)).status).toBe(200));
  });

  it('sends the end to an open page once a failed save works again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url, start, waitFor, manager, store } = await useRunApi([planReply()], { saveRetryDelaysMs: [50] });
    vi.spyOn(store, 'finishRun').mockRejectedValueOnce(new Error('no database'));
    const id = await start();
    await waitFor(id, 'waiting_for_approval');
    const stream = readEvents(`${url}/${id}/events`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager!.cancel(id);
    const types = (await stream).events.map(({ event }) => event.type);
    expect(types.filter((type) => type === 'run_finished')).toHaveLength(1);
    expect(types.at(-1)).toBe('run_finished');
    await waitFor(id, 'cancelled');
  });

  it('ends the stream when saving the result was given up', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url, start, waitFor, manager, store } = await useRunApi([planReply()], { saveRetryDelaysMs: [1, 1] });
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
          ? await fetch(url, { method: 'POST', headers: signedIn() }).then(async (r) => ({ status: r.status, body: await r.json() }))
          : await call('', body);
      expect(response).toMatchObject({ status: 400, body: { error: { code: 'INVALID_BODY' } } });
      expect(requests).toHaveLength(0);
    },
  );

  it('does not accept a form from another website', async () => {
    const { url, requests } = await useRunApi();
    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
      const body = '{"duplicateRefund":true}';
      expect((await fetch(url, { method: 'POST', headers: { ...signedIn(), 'Content-Type': type }, body })).status).toBe(400);
    }
    expect(requests).toHaveLength(0);
  });

  it('allows only our website to send JSON from a browser', async () => {
    const { url } = await useRunApi();
    const response = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://other.example' } });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(WEB_ORIGIN);
    expect(response.headers.get('access-control-allow-headers')).toBe('Authorization, Content-Type, Last-Event-ID');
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
    expect((await fetch(url, { headers: signedIn() })).status).toBe(404);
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
    const { call, waitFor, manager, store } = await useRunApi([planReply(), planReply(), planReply()], { startLimits: { maxActiveRuns: 2 } });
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
    const { call, start, manager, waitFor } = await useRunApi([planReply()], { startLimits: { maxStartsPerHour: 1 } });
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

  const plans = (count: number) => Array.from({ length: count }, () => planReply());
  /** As it arrives through Cloudflare: Render adds Cloudflare's address after whatever was sent. */
  const from = (address: string, { 'X-Forwarded-For': sent = '', ...more }: Record<string, string> = {}) => ({
    'CF-Connecting-IP': address,
    'X-Forwarded-For': `${sent && `${sent}, `}${address}, 104.22.17.40`,
    ...more,
  });
  const body = { duplicateRefund: true };

  it('limits each visitor by the address from Cloudflare, whatever else the request claims', async () => {
    const { call } = await useRunApi(plans(3), {
      behindCloudflare: true,
      startLimits: { maxStartsPerHourPerVisitor: 1 },
    });
    expect((await call('', body, from('198.51.100.1'))).status).toBe(202);
    const forged: Record<string, string>[] = [
      { 'X-Forwarded-For': '203.0.113.9' },
      { 'X-Forwarded-For': '203.0.113.8, 203.0.113.7' },
      { 'True-Client-IP': '203.0.113.6', 'X-Real-IP': '203.0.113.5', Forwarded: 'for=203.0.113.4' },
    ];
    for (const headers of forged) {
      const answer = await call('', body, from('198.51.100.1', headers));
      expect(answer).toMatchObject({ status: 429, body: { error: { code: 'VISITOR_HOURLY_LIMIT' } } });
    }
    expect((await call('', body, from('198.51.100.2'))).status).toBe(202);
  });

  it('counts requests without a usable address as one visitor', async () => {
    const { call } = await useRunApi(plans(1), {
      behindCloudflare: true,
      startLimits: { maxStartsPerHourPerVisitor: 1 },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await call('', body)).status).toBe(202);
    expect(warn).toHaveBeenCalledOnce();
    for (const address of ['nonsense', '198.51.100.1, 198.51.100.2', '']) {
      const headers = from(address, { 'X-Forwarded-For': '203.0.113.9' });
      expect((await call('', body, headers)).status).toBe(429);
    }
  });

  it('gives senders who avoided Cloudflare one shared place, whoever they claim to be', async () => {
    const { call } = await useRunApi(plans(3), { behindCloudflare: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A new account every time, so only the address can stop them.
    const direct = (claimed: string) =>
      call('', body, {
        ...signedIn(`account of ${claimed}`),
        'CF-Connecting-IP': claimed,
        'X-Forwarded-For': `${claimed}, 104.22.17.40, 192.0.2.66`,
      });
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => direct(`198.51.100.${i}`)));
    expect(answers.filter(({ status }) => status === 202)).toHaveLength(2);
    // They cannot use up the places of a real visitor whose address they claim.
    expect((await call('', body, from('198.51.100.0'))).status).toBe(202);
  });

  it('starts no run that the Gemini budget might not cover', async () => {
    // One run may need 28 requests, so 56 cover two runs, but not after one request is spent.
    const { call, requests, waitFor } = await useRunApi(plans(2), { startLimits: { maxGeminiRequestsPerDay: 56 } });
    const { id } = (await call('', body)).body;
    await waitFor(id, 'waiting_for_approval');
    expect(await call('', body)).toEqual({
      status: 429,
      body: {
        error: { code: 'DAILY_LIMIT_REACHED', message: 'This site has reached its daily limit for new investigations.' },
      },
    });
    expect(requests).toHaveLength(1);
  });

  it('ignores all address headers where Cloudflare is not in front', async () => {
    const { call } = await useRunApi(plans(1), { startLimits: { maxStartsPerHourPerVisitor: 1 } });
    expect((await call('', body, from('198.51.100.1'))).status).toBe(202);
    const other = from('198.51.100.2', { 'X-Forwarded-For': '203.0.113.9' });
    expect((await call('', body, other)).status).toBe(429);
  });

  it('gives a visitor no extra place for parallel requests, and leaves room for others', async () => {
    const { call, store } = await useRunApi(plans(3), { behindCloudflare: true });
    const createRun = store.createRun.bind(store);
    vi.spyOn(store, 'createRun').mockImplementation(async (run) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return createRun(run);
    });
    const accounts = Array.from({ length: 10 }, (_, i) => signedIn(`account_${i}`));
    const greedy = await Promise.all(accounts.map((account) => call('', body, from('198.51.100.1', account))));
    expect(greedy.filter(({ status }) => status === 202)).toHaveLength(2);
    expect(greedy.filter(({ status }) => status === 429)).toHaveLength(8);
    expect((await call('', body, from('198.51.100.2'))).status).toBe(202);
  });

  it('limits each user, whatever address they use', async () => {
    const { call } = await useRunApi(plans(3), { behindCloudflare: true });
    const starts = Array.from({ length: 10 }, (_, i) => call('', body, from(`198.51.100.${i}`)));
    const answers = await Promise.all(starts);
    expect(answers.filter(({ status }) => status === 202)).toHaveLength(2);
    expect(answers.find(({ status }) => status === 429)!.body.error.code).toBe('USER_ACTIVE_LIMIT');
    expect((await call('', body, from('198.51.100.1', signedIn('user_ben')))).status).toBe(202);
  });

  it('starts nothing if the start cannot be counted', async () => {
    const { call, ledger, requests, store } = await useRunApi(plans(1));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(ledger, 'reserveStart').mockRejectedValue(new Error('no database at 10.0.0.1'));
    const answer = await call('', body);
    expect(answer).toMatchObject({ status: 500, body: { error: { code: 'INTERNAL_ERROR' } } });
    expect(JSON.stringify(answer)).not.toContain('10.0.0.1');
    expect(await store.listRuns(10)).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  it('says how long to wait, and nothing about other visitors or the backend', async () => {
    const { call } = await useRunApi(plans(1), { behindCloudflare: true, startLimits: { maxStartsPerDay: 1 } });
    await call('', body, from('198.51.100.1'));
    const answer = await call('', body, from('198.51.100.2'));
    expect(answer).toEqual({
      status: 429,
      body: {
        error: {
          code: 'DAILY_LIMIT_REACHED',
          message: 'This site has reached its daily limit for new investigations. Try again in about 24 hours.',
        },
      },
      retryAfter: expect.stringMatching(/^86[34]\d\d$/),
    });
  });

  it('frees the place of a run that could not be saved', async () => {
    const { call, store } = await useRunApi(plans(1), { startLimits: { maxActiveRuns: 1 } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(store, 'createRun').mockRejectedValueOnce(new Error('no database'));
    expect(await call('', body)).toMatchObject({ status: 500, body: { error: { code: 'INTERNAL_ERROR' } } });
    expect((await call('', body)).status).toBe(202);
  });

  it('never saves, shows or logs the address of a visitor', async () => {
    const lines: string[] = [];
    const { call, store, manager, waitFor } = await useRunApi(plans(1), {
      behindCloudflare: true,
      log: (line) => lines.push(line),
    });
    const { id } = (await call('', body, from('198.51.100.77'))).body;
    manager!.cancel(id);
    const shown = await waitFor(id, 'cancelled');
    await manager!.finished(id);
    expect(lines).toHaveLength(1);
    const kept = [shown, lines, await store.listRuns(10), await store.listEvents(id), await store.getEvidence(id)];
    expect(JSON.stringify(kept)).not.toContain('198.51.100');
  });
});

describe('sign-in', () => {
  const id = 'run_00000000-0000-0000-0000-000000000000';
  const routes: [method: string, path: string][] = [
    ['POST', ''],
    ['GET', `/${id}`],
    ['GET', `/${id}/report`],
    ['GET', `/${id}/events`],
    ['POST', `/${id}/approval`],
    ['POST', `/${id}/cancel`],
    ['GET', '/not-a-run'],
    ['GET', ''],
  ];

  it.each(routes)('is required for %s %s, before anything is read or started', async (method, path) => {
    const { url, manager, store, requests } = await useRunApi([planReply()]);
    const touched = [
      vi.spyOn(store, 'getRun'),
      vi.spyOn(store, 'listEvents'),
      vi.spyOn(store, 'createRun'),
      vi.spyOn(manager!, 'decide'),
      vi.spyOn(manager!, 'cancel'),
    ];
    const headers = { 'Content-Type': 'application/json' };
    const body = method === 'POST' ? '{"duplicateRefund":true}' : undefined;
    const response = await fetch(url + path, { method, headers, body });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: 'NOT_SIGNED_IN', message: 'Sign in to continue.' } });
    // Otherwise our own website could not read why it was refused.
    expect(response.headers.get('access-control-allow-origin')).toBe(WEB_ORIGIN);
    for (const spy of touched) expect(spy).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it('is not accepted in the address, where logs would keep it', async () => {
    const { url } = await useRunApi();
    const token = createToken('user_1', WEB_ORIGIN);
    for (const name of ['token', 'access_token', '__session']) {
      expect((await fetch(`${url}/${id}/events?${name}=${token}`)).status).toBe(401);
    }
    expect((await fetch(`${url}/${id}`, { headers: { Cookie: `__session=${token}` } })).status).toBe(401);
  });

  it('does not approve anything: a signed-in run still waits for an explicit answer', async () => {
    const { call, start, waitFor, shops, requests } = await useRunApi([planReply(), refundTwice]);
    const runId = await start();
    await waitFor(runId, 'waiting_for_approval');
    for (let i = 0; i < 5; i++) await call(`/${runId}`);
    expect(await call(`/${runId}/approval`, { decision: 'approve' })).toMatchObject({ status: 400 });
    expect(await call(`/${runId}/approval`, {})).toMatchObject({ status: 400 });
    expect((await waitFor(runId, 'waiting_for_approval')).approval.status).toBe('pending');
    expect(shops.started).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it('is checked again when a long stream continues, and no event is lost', async () => {
    const { url, start, answer, waitFor } = await useRunApi([planReply(), refundTwice, minimize], { maxStreamMs: 150 });
    const runId = await start();
    await waitFor(runId, 'waiting_for_approval');
    const first = await readEvents(`${url}/${runId}/events`);
    expect(first.events.at(-1)!.event.type).toBe('approval_requested');
    const after = first.events.at(-1)!.number;
    expect((await fetch(`${url}/${runId}/events`, { headers: { 'Last-Event-ID': String(after) } })).status).toBe(401);
    await answer(runId, 'approve');
    await waitFor(runId, 'completed');
    const second = await readEvents(`${url}/${runId}/events`, { after });
    expect(second.events[0]!.number).toBe(after + 1);
    expect(second.events.at(-1)!.event.type).toBe('run_finished');
  });
});

describe('run ownership', () => {
  const MISSING = 'run_00000000-0000-0000-0000-000000000000';
  const NOT_FOUND = { error: { code: 'RUN_NOT_FOUND', message: 'This investigation does not exist.' } };
  const ben = signedIn('user_ben');

  /** Everything that a browser can see of an answer, except the time. */
  const ask = async (url: string, method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(url + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(method === 'POST' && { body: JSON.stringify(body ?? {}) }),
    });
    const shown = Object.fromEntries([...response.headers].filter(([name]) => name !== 'date'));
    return { status: response.status, headers: shown, body: await response.text() };
  };
  const routes: [method: string, path: string][] = [
    ['GET', ''],
    ['GET', '/report'],
    ['GET', '/events'],
    ['POST', '/approval'],
    ['POST', '/cancel'],
  ];

  it.each(routes)('hides a waiting run from another user: %s /{id}%s', async (method, path) => {
    const { url, start, waitFor, manager, store, shops, requests } = await useRunApi([planReply()]);
    const id = await start();
    const { approval } = await waitFor(id, 'waiting_for_approval');
    const actions = [vi.spyOn(manager!, 'decide'), vi.spyOn(manager!, 'cancel'), vi.spyOn(manager!, 'subscribe')];
    // Ben knows everything that Anna knows, except how to sign in as her.
    const { approvalId, fingerprint } = approval;
    const body = { approvalId, fingerprint, decision: 'approve' };

    const other = await ask(url, method, `/${id}${path}`, ben, body);
    expect(other.status).toBe(404);
    expect(JSON.parse(other.body)).toEqual(NOT_FOUND);
    // A run that never existed, and an ID that cannot exist, look exactly the same.
    expect(await ask(url, method, `/${MISSING}${path}`, ben, body)).toEqual(other);
    expect(await ask(url, method, `/nonsense${path}`, ben, body)).toEqual(other);

    for (const spy of actions) expect(spy).not.toHaveBeenCalled();
    expect(await store.getRun(id)).toMatchObject({ status: 'waiting_for_approval', approval: { status: 'pending' } });
    expect(shops.started).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it.each(routes)('hides a finished run with its report and evidence: %s /{id}%s', async (method, path) => {
    const { url, start, answer, waitFor } = await useRunApi([planReply(), refundTwice, minimize]);
    const id = await start();
    await answer(id, 'approve');
    await waitFor(id, 'completed');
    const other = await ask(url, method, `/${id}${path}`, ben);
    expect(other).toEqual(await ask(url, method, `/${MISSING}${path}`, ben));
    expect(other.status).toBe(404);
  });

  it('ignores every claim about the user outside the token', async () => {
    const { url, start, waitFor, store } = await useRunApi([planReply()]);
    const id = await start();
    await waitFor(id, 'waiting_for_approval');
    const claims = { 'X-User-Id': 'user_1', 'X-Owner-Id': 'user_1', Cookie: 'userId=user_1; ownerId=user_1' };
    const paths = [`/${id}?ownerId=user_1&userId=user_1`, `/${id}/events?ownerId=user_1`, `/${id}/report?sub=user_1`];
    for (const path of paths) expect((await ask(url, 'GET', path, { ...ben, ...claims })).status).toBe(404);
    const body = { ownerId: 'user_1', userId: 'user_1' };
    expect((await ask(url, 'POST', `/${id}/cancel`, { ...ben, ...claims }, body)).status).toBe(404);
    expect((await store.getRun(id))!.status).toBe('waiting_for_approval');
  });

  it('takes the owner of a new run only from the token', async () => {
    const { call, store } = await useRunApi([planReply()]);
    for (const extra of [{ ownerId: 'user_1' }, { userId: 'user_1' }]) {
      expect((await call('', { duplicateRefund: true, ...extra }, ben)).status).toBe(400);
    }
    const { body } = await call('?ownerId=user_1', { duplicateRefund: true }, { ...ben, 'X-Owner-Id': 'user_1' });
    expect((await store.getRun(body.id))!.ownerId).toBe('user_ben');
  });

  it('lets two users work side by side, each only with their own run', async () => {
    const { url, call, waitFor, manager } = await useRunApi([planReply(), planReply()]);
    const anna = (await call('', { duplicateRefund: true })).body.id;
    const bens = (await call('', { duplicateRefund: false }, ben)).body.id;
    await waitFor(anna, 'waiting_for_approval');
    await vi.waitFor(async () => {
      expect(JSON.parse((await ask(url, 'GET', `/${bens}`, ben)).body).status).toBe('waiting_for_approval');
    });
    expect((await ask(url, 'GET', `/${bens}`, signedIn())).status).toBe(404);
    expect((await ask(url, 'GET', `/${anna}`, ben)).status).toBe(404);

    // Ben's answer for his own plan cannot be sent to Anna's run, and stopping his leaves hers alone.
    const { approval } = JSON.parse((await ask(url, 'GET', `/${bens}`, ben)).body);
    const body = { approvalId: approval.approvalId, fingerprint: approval.fingerprint, decision: 'approve' };
    expect((await ask(url, 'POST', `/${anna}/approval`, ben, body)).status).toBe(404);
    expect((await ask(url, 'POST', `/${bens}/cancel`, ben)).status).toBe(202);
    await manager!.finished(bens);
    expect((await call(`/${anna}`)).body.status).toBe('waiting_for_approval');
  });

  it('gives no live event to another user, not even one that follows', async () => {
    const { url, start, answer, waitFor } = await useRunApi([planReply(), refundTwice, minimize]);
    const id = await start();
    await waitFor(id, 'waiting_for_approval');
    for (const last of ['0', '1', '999']) {
      const response = await fetch(`${url}/${id}/events`, { headers: { ...ben, 'Last-Event-ID': last } });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(NOT_FOUND);
    }
    const own = readEvents(`${url}/${id}/events`);
    await answer(id, 'approve');
    expect((await own).events.at(-1)!.event.type).toBe('run_finished');
  });

  it('still belongs to its owner after signing in again', async () => {
    const { url, start, waitFor } = await useRunApi([planReply()]);
    const id = await start();
    await waitFor(id, 'waiting_for_approval');
    const token = createToken('user_1', WEB_ORIGIN, { claims: { sid: 'sess_2' } });
    expect((await ask(url, 'GET', `/${id}`, { Authorization: `Bearer ${token}` })).status).toBe(200);
  });

  it('never shows or logs the owner', async () => {
    const lines: string[] = [];
    const errors = vi.spyOn(console, 'error');
    const { url, start, answer, waitFor } = await useRunApi([planReply(), refundTwice, minimize], {
      log: (line) => lines.push(line),
    });
    const id = await start();
    await answer(id, 'approve');
    await waitFor(id, 'completed');
    const { text } = await readEvents(`${url}/${id}/events`);
    const answers = await Promise.all(['', '/report'].map((path) => ask(url, 'GET', `/${id}${path}`, signedIn())));
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    const seen = JSON.stringify([text, answers, lines, errors.mock.calls]);
    expect(seen).not.toContain('user_1');
    expect(seen).not.toContain('ownerId');
  });

  it.each(routes)('refuses, and does not guess, when the owner cannot be read: %s /{id}%s', async (method, path) => {
    const { url, start, waitFor, store, manager } = await useRunApi([planReply()]);
    const id = await start();
    const { approval } = await waitFor(id, 'waiting_for_approval');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(store, 'getRun').mockRejectedValue(new Error('no database at 10.0.0.1'));
    const actions = [vi.spyOn(manager!, 'decide'), vi.spyOn(manager!, 'cancel'), vi.spyOn(store, 'listEvents')];
    const body = { approvalId: approval.approvalId, fingerprint: approval.fingerprint, decision: 'approve' };
    const answer = await ask(url, method, `/${id}${path}`, ben, body);
    expect(answer.status).toBe(500);
    expect(answer.body).not.toContain('10.0.0.1');
    expect(String(logged.mock.calls[0]![1])).toContain('no database');
    for (const spy of actions) expect(spy).not.toHaveBeenCalled();
  });

  it('is checked in one place that every route for a run passes', async () => {
    const router = runRoutes({ requireUser: (_req, _res, next) => next(), manager: null, store: new InMemoryRunStore() });
    const paths = router.stack.flatMap(({ route }) => (route ? [route.path] : []));
    expect(paths.sort()).toEqual(['/', '/:id', '/:id/approval', '/:id/cancel', '/:id/events', '/:id/report']);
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
    expect(JSON.parse(lines[0]!)).toEqual({ run: id, status: 'completed', errorCode: null, saved: true, stopReason: 'proof_verified', ...metrics });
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
