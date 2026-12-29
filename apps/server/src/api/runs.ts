import express, { type RequestHandler, type Response, type Router } from 'express';
import { z } from 'zod';
import { describeLimits, type DecisionResult } from '../policy/approval-gate.js';
import type { RunManager } from '../runs/run-manager.js';
import { summarizeEvents } from '../runs/run-metrics.js';
import { RunLimitError, type RunLimitCode } from '../runs/start-limits.js';
import type { RunStore, StoredEvent, StoredRun } from '../store/run-store.js';
import { currentUser } from './auth.js';
import { identifyVisitor, UNKNOWN_VISITOR } from './visitor.js';

const startSchema = z.strictObject({ duplicateRefund: z.boolean() });
const RUN_ID = /^run_[0-9a-f-]{36}$/;

const LIMIT_MESSAGES: Record<RunLimitCode, string> = {
  TOO_MANY_ACTIVE_RUNS: 'Other investigations are still running. Try again in a few minutes.',
  TOO_MANY_STARTS: 'This site has reached its hourly limit for new investigations.',
  DAILY_LIMIT_REACHED: 'This site has reached its daily limit for new investigations.',
  USER_ACTIVE_LIMIT: 'You already have investigations open. Finish or stop one of them first.',
  USER_HOURLY_LIMIT: 'You have reached your hourly limit for new investigations.',
  VISITOR_ACTIVE_LIMIT: 'Too many investigations are open from your network. Try again in a few minutes.',
  VISITOR_HOURLY_LIMIT: 'Your network has reached its hourly limit for new investigations.',
};

function describeWait(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes >= 120) return `Try again in about ${Math.ceil(minutes / 60)} hours.`;
  return `Try again in about ${minutes === 1 ? '1 minute' : `${minutes} minutes`}.`;
}
const DECISION_MESSAGES: Record<Extract<DecisionResult, { ok: false }>['code'], string> = {
  INVALID_DECISION: 'The answer is not valid.',
  NOTHING_TO_DECIDE: 'There is no plan to decide on yet.',
  WRONG_APPROVAL: 'This answer belongs to another plan.',
  PLAN_CHANGED: 'This answer does not match the plan of this run.',
  ALREADY_DECIDED: 'This plan is already decided or expired.',
};

const fail = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ error: { code, message } });

/** What the owner of a run sees. The owner's ID stays in the backend. */
export function showRun({ ownerId: _ownerId, ...run }: StoredRun, events: readonly StoredEvent[]) {
  return {
    ...run,
    // In words, so the page cannot describe a limit differently from the backend.
    limitTexts: run.approval ? describeLimits(run.approval.scope) : [],
    metrics: summarizeEvents(events),
  };
}

export interface RunRoutesOptions {
  /** Runs before everything else on every route, so no route can forget it. */
  requireUser: RequestHandler;
  /** Null when no Gemini key is set. Saved runs can still be read. */
  manager: RunManager | null;
  store: RunStore;
  /** True only where Cloudflare handles every request. Decides how visitors are told apart. */
  behindCloudflare?: boolean;
  keepAliveMs?: number;
  maxOpenStreams?: number;
  /** A stream ends after this time. The browser continues it, but must show a new token. */
  maxStreamMs?: number;
}

/**
 * Starts, answers, cancels and shows runs. Users reach only the runs that they started.
 */
export function runRoutes({
  requireUser,
  manager,
  store,
  behindCloudflare = false,
  keepAliveMs = 15_000,
  maxOpenStreams = 50,
  maxStreamMs = 5 * 60_000,
}: RunRoutesOptions): Router {
  const router = express.Router();
  let openStreams = 0;

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.use(requireUser);
  // Only JSON is read, so a plain form on another website cannot start or approve a run.
  router.use(express.json({ limit: '10kb' }));
  // Runs before every route with ":id", so none can forget to check the owner. A run of somebody
  // else gets exactly the answer of a missing run, so nobody can find out that it exists.
  router.param('id', async (_req, res, next, id: string) => {
    try {
      const run = RUN_ID.test(id) ? await store.getRun(id) : null;
      if (!run || run.ownerId !== currentUser(res)) {
        return void fail(res, 404, 'RUN_NOT_FOUND', 'This investigation does not exist.');
      }
      res.locals.run = run;
      next();
    } catch (error) {
      next(error);
    }
  });
  const ownRun = (res: Response) => res.locals.run as StoredRun;

  const notActive = (res: Response) =>
    void fail(res, 409, 'RUN_NOT_ACTIVE', 'This investigation has already ended.');

  router.post('/', async (req, res) => {
    const input = startSchema.safeParse(req.body);
    if (!input.success) return void fail(res, 400, 'INVALID_BODY', 'Send {"duplicateRefund": true or false}.');
    if (!manager) return void fail(res, 503, 'GEMINI_NOT_CONFIGURED', 'The backend has no Gemini key.');
    const visitor = identifyVisitor(req, behindCloudflare);
    if (visitor === UNKNOWN_VISITOR) console.warn('A start request had no usable address, so it shares one limit.');
    try {
      res.status(202).json({ id: await manager.start(input.data, { ownerId: currentUser(res), visitor }) });
    } catch (error) {
      if (!(error instanceof RunLimitError)) throw error;
      const { code, retryAfterMs } = error;
      if (retryAfterMs !== null) res.setHeader('Retry-After', Math.ceil(retryAfterMs / 1000));
      const wait = retryAfterMs === null ? '' : ` ${describeWait(retryAfterMs)}`;
      fail(res, 429, code, LIMIT_MESSAGES[code] + wait);
    }
  });

  router.get('/:id', async (_req, res) => {
    const run = ownRun(res);
    res.json(showRun(run, await store.listEvents(run.id)));
  });

  router.get('/:id/report', (_req, res) => {
    const { report } = ownRun(res);
    if (!report) return void fail(res, 409, 'REPORT_NOT_READY', 'This investigation has no report.');
    res.json(report);
  });

  router.post('/:id/approval', (req, res) => {
    const { id } = ownRun(res);
    // The address says which run is meant. The approval gate checks everything else.
    const result = manager?.decide(id, { ...req.body, runId: id }) ?? null;
    if (!result) return notActive(res);
    if (result.ok) return void res.json({ status: result.status });
    const { code } = result;
    fail(res, code === 'INVALID_DECISION' ? 400 : 409, code, DECISION_MESSAGES[code]);
  });

  router.post('/:id/cancel', (_req, res) => {
    if (!manager?.cancel(ownRun(res).id)) return notActive(res);
    res.status(202).json({ status: 'cancelling' });
  });

  /**
   * Live progress. The store is the only source: a new event just makes the stream read the
   * events after the last one it sent, so a reconnecting browser misses and repeats nothing.
   */
  router.get('/:id/events', async (req, res) => {
    const { id } = ownRun(res);
    const seen = Number(req.get('last-event-id') ?? 0);
    let last = Number.isSafeInteger(seen) && seen > 0 ? seen : 0;
    // 204 tells the browser to stop reconnecting.
    if (!manager?.isActive(id) && (await store.listEvents(id, last)).length === 0) {
      return void res.status(204).end();
    }
    if (openStreams >= maxOpenStreams) return void fail(res, 503, 'BUSY', 'Too many open streams.');

    openStreams += 1;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      // Asks proxies to pass events on immediately instead of collecting them.
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    let reading = false;
    let readAgain = false;
    const sendNew = async () => {
      readAgain = true;
      if (reading) return;
      reading = true;
      try {
        while (readAgain && !res.writableEnded) {
          readAgain = false;
          // Asked before reading: a run that ends meanwhile wakes this loop once more.
          const active = manager?.isActive(id) ?? false;
          for (const entry of await store.listEvents(id, last)) {
            last = entry.number;
            res.write(`id: ${entry.number}\ndata: ${JSON.stringify(entry)}\n\n`);
            if (entry.event.type === 'run_finished') return void res.end();
          }
          if (!active) return void res.end();
        }
      } catch (error) {
        console.error('Reading run events failed:', error);
        // The browser reconnects and asks again from the last event it got.
        res.end();
      } finally {
        reading = false;
      }
    };
    const unsubscribe = manager?.subscribe(id, () => void sendNew());
    // Proxies close a silent connection, for example while the user reads the plan.
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), keepAliveMs);
    const endOfStream = setTimeout(() => res.end(), maxStreamMs);
    res.on('close', () => {
      clearInterval(keepAlive);
      clearTimeout(endOfStream);
      unsubscribe?.();
      openStreams -= 1;
    });
    void sendNew();
  });

  return router;
}
