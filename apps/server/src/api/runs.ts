import express, { type Response, type Router } from 'express';
import { z } from 'zod';
import { describeLimits, type DecisionResult } from '../policy/approval-gate.js';
import { RunLimitError, type RunManager } from '../runs/run-manager.js';
import { summarizeEvents } from '../runs/run-metrics.js';
import type { RunStore } from '../store/run-store.js';

const startSchema = z.strictObject({ duplicateRefund: z.boolean() });
const RUN_ID = /^run_[0-9a-f-]{36}$/;

const LIMIT_MESSAGES: Record<RunLimitError['code'], string> = {
  TOO_MANY_ACTIVE_RUNS: 'Other investigations are still running. Try again in a few minutes.',
  TOO_MANY_STARTS: 'The hourly limit for new investigations is reached. Try again later.',
};
const DECISION_MESSAGES: Record<Extract<DecisionResult, { ok: false }>['code'], string> = {
  INVALID_DECISION: 'The answer is not valid.',
  NOTHING_TO_DECIDE: 'There is no plan to decide on yet.',
  WRONG_APPROVAL: 'This answer belongs to another plan.',
  PLAN_CHANGED: 'This answer does not match the plan of this run.',
  ALREADY_DECIDED: 'This plan is already decided or expired.',
};

const fail = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ error: { code, message } });

export interface RunRoutesOptions {
  /** Null when no Gemini key is set. Saved runs can still be read. */
  manager: RunManager | null;
  store: RunStore;
  keepAliveMs?: number;
  maxOpenStreams?: number;
}

/**
 * Starts, answers, cancels and shows runs. There is no login: whoever knows a run's random ID
 * may see and control it, so no route lists the runs.
 */
export function runRoutes({ manager, store, keepAliveMs = 15_000, maxOpenStreams = 50 }: RunRoutesOptions): Router {
  const router = express.Router();
  let openStreams = 0;

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // Only JSON is read, so a plain form on another website cannot start or approve a run.
  router.use(express.json({ limit: '10kb' }));
  router.param('id', (_req, res, next, id: string) => {
    if (RUN_ID.test(id)) return next();
    fail(res, 404, 'RUN_NOT_FOUND', 'This investigation does not exist.');
  });

  /** For a run that is not active: is it over, or did it never exist? */
  const notActive = async (res: Response, id: string) =>
    (await store.getRun(id))
      ? fail(res, 409, 'RUN_NOT_ACTIVE', 'This investigation has already ended.')
      : fail(res, 404, 'RUN_NOT_FOUND', 'This investigation does not exist.');

  router.post('/', async (req, res) => {
    const input = startSchema.safeParse(req.body);
    if (!input.success) return void fail(res, 400, 'INVALID_BODY', 'Send {"duplicateRefund": true or false}.');
    if (!manager) return void fail(res, 503, 'GEMINI_NOT_CONFIGURED', 'The backend has no Gemini key.');
    try {
      res.status(202).json({ id: await manager.start(input.data) });
    } catch (error) {
      if (!(error instanceof RunLimitError)) throw error;
      fail(res, 429, error.code, LIMIT_MESSAGES[error.code]);
    }
  });

  router.get('/:id', async (req, res) => {
    const run = await store.getRun(req.params.id);
    if (!run) return void fail(res, 404, 'RUN_NOT_FOUND', 'This investigation does not exist.');
    res.json({
      ...run,
      // In words, so the page cannot describe a limit differently from the backend.
      limitTexts: run.approval ? describeLimits(run.approval.scope) : [],
      metrics: summarizeEvents(await store.listEvents(run.id)),
    });
  });

  router.get('/:id/report', async (req, res) => {
    const run = await store.getRun(req.params.id);
    if (!run) return void fail(res, 404, 'RUN_NOT_FOUND', 'This investigation does not exist.');
    if (!run.report) return void fail(res, 409, 'REPORT_NOT_READY', 'This investigation has no report.');
    res.json(run.report);
  });

  router.post('/:id/approval', async (req, res) => {
    const { id } = req.params;
    // The address says which run is meant. The approval gate checks everything else.
    const result = manager?.decide(id, { ...req.body, runId: id }) ?? null;
    if (!result) return void (await notActive(res, id));
    if (result.ok) return void res.json({ status: result.status });
    const { code } = result;
    fail(res, code === 'INVALID_DECISION' ? 400 : 409, code, DECISION_MESSAGES[code]);
  });

  router.post('/:id/cancel', async (req, res) => {
    const { id } = req.params;
    if (!manager?.cancel(id)) return void (await notActive(res, id));
    res.status(202).json({ status: 'cancelling' });
  });

  /**
   * Live progress. The store is the only source: a new event just makes the stream read the
   * events after the last one it sent, so a reconnecting browser misses and repeats nothing.
   */
  router.get('/:id/events', async (req, res) => {
    const { id } = req.params;
    const seen = Number(req.get('last-event-id') ?? 0);
    let last = Number.isSafeInteger(seen) && seen > 0 ? seen : 0;
    if (!(await store.getRun(id))) {
      return void fail(res, 404, 'RUN_NOT_FOUND', 'This investigation does not exist.');
    }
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
    res.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe?.();
      openStreams -= 1;
    });
    void sendNew();
  });

  return router;
}
