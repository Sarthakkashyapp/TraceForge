import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { AgentEvent, StopReason } from '../agent/agent.js';
import { startInvestigation, type SandboxInvestigation, type SandboxRun } from '../agent/investigate-sandbox.js';
import { operationIdSchema } from '../contracts/shop-api.js';
import { REFUND_WITHIN_PAYMENT } from '../engine/invariants.js';
import type { AskModel } from '../llm/gemini.js';
import type { Sandbox } from '../mock-api/sandbox.js';
import type { SeededBugs } from '../mock-api/shop-state.js';
import type { ApprovalRequest, DecisionResult } from '../policy/approval-gate.js';
import type { FinalStatus, FinishedRun, RunEvent, RunStore, StoredEvent } from '../store/run-store.js';
import type { UsageLedger } from '../store/usage-ledger.js';
import { summarizeEvents } from './run-metrics.js';
import { StartLimits, type Starter, type StartLimitOptions } from './start-limits.js';

/** Waits between attempts to save the end of a run: about ten minutes in total. */
const SAVE_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 30_000, ...Array.from({ length: 9 }, () => 60_000)];

export interface RunManagerOptions {
  store: RunStore;
  /** A model counts its own retries, so every run gets a new one. */
  createModel: (runId: string) => AskModel;
  /** Counts starts and Gemini requests. `createModel` must pay from the same one. */
  ledger: UsageLedger;
  startShop: (bugs: SeededBugs) => Promise<Sandbox>;
  limits?: Pick<SandboxInvestigation, 'agentLimits' | 'approvalTtlMs' | 'requestLimits'>;
  startLimits?: Partial<StartLimitOptions>;
  saveRetryDelaysMs?: readonly number[];
  /** Gets one line of JSON when a run ends: numbers and codes only, no content. */
  log?: (line: string) => void;
}

function finalStatus(stopReason: StopReason): FinalStatus {
  if (stopReason === 'cancelled') return 'cancelled';
  return stopReason === 'model_error' || stopReason === 'tool_error' ? 'failed' : 'completed';
}

/**
 * Runs investigations in the background and saves what they report. This is the only
 * code that connects the agent to the store; neither of the two knows about the other.
 */
export class RunManager {
  readonly #options: RunManagerOptions;
  readonly #active = new Map<string, { run: SandboxRun; cancel: () => void; finished: Promise<void> }>();
  readonly #listeners = new Map<string, Set<() => void>>();
  readonly #startLimits: StartLimits;

  constructor(options: RunManagerOptions) {
    this.#options = options;
    this.#startLimits = new StartLimits(options.ledger, options.startLimits);
  }

  /**
   * Starts a run and returns its ID. Rejects, and starts nothing, over a limit or if it cannot
   * be saved. The visitor is only used for the limits and is never saved or logged.
   */
  async start(bugs: SeededBugs, { ownerId, visitor }: Starter): Promise<string> {
    const freePlace = await this.#startLimits.take({ ownerId, visitor });
    try {
      const id = `run_${randomUUID()}`;
      await this.#options.store.createRun({ id, ownerId, bugs, createdAt: new Date().toISOString() });
      this.#run(id, bugs, freePlace);
      return id;
    } catch (error) {
      freePlace();
      throw error;
    }
  }

  #run(id: string, bugs: SeededBugs, freePlace: () => void): void {
    const { store, createModel, startShop, limits, log = () => {} } = this.#options;

    const controller = new AbortController();
    let request: ApprovalRequest | null = null;
    let lastNumber = 0;
    const events: StoredEvent[] = [];
    const number = (event: RunEvent) => {
      const entry = { number: ++lastNumber, at: new Date().toISOString(), event };
      events.push(entry);
      return entry;
    };

    // One write after another, so the saved order is the real order. After a failed write
    // nothing more is saved, and the run stops: history with a hole would be misleading.
    let writes = Promise.resolve();
    let storageFailed = false;
    const save = (event: AgentEvent) => {
      const entry = number(event);
      let changes: Parameters<RunStore['addEvent']>[2];
      if (event.type === 'approval_requested') {
        request = event.request;
        const approval = { ...request, status: 'pending' as const, decidedAt: null };
        changes = { status: 'waiting_for_approval', approval };
      } else if (event.type === 'approval_decided' && request) {
        const { status, decidedAt } = event;
        const approval = { ...request, status, decidedAt };
        changes = { approval, ...(status === 'approved' && { status: 'running' as const }) };
      }
      writes = writes.then(() => store.addEvent(id, entry, changes)).then(() => this.#notify(id));
      writes.catch((error: unknown) => {
        if (storageFailed) return;
        storageFailed = true;
        console.error(`Saving ${id} failed:`, error);
        controller.abort();
      });
    };

    const run = startInvestigation({
      ...limits,
      runId: id,
      available: { operationIds: operationIdSchema.options, actors: ['userA'] },
      rules: [REFUND_WITHIN_PAYMENT],
      askModel: createModel(id),
      signal: controller.signal,
      onEvent: save,
      startSandbox: async () => {
        // The approval must be saved before anything can act on it.
        await writes;
        if (controller.signal.aborted) throw new Error('This run was cancelled.');
        return startShop(bugs);
      },
    });

    const finish = async () => {
      let result: Omit<FinishedRun, 'lastEvent'>;
      try {
        const { stopReason, errorCode, report, evidence } = await run.result;
        result = { status: finalStatus(stopReason), errorCode, report, evidence };
      } catch (error) {
        console.error(`${id} stopped unexpectedly:`, error);
        result = { status: 'failed', errorCode: 'INTERNAL_ERROR', report: null, evidence: null };
      }
      await writes.catch(() => {});
      if (storageFailed) result = { ...result, status: 'failed', errorCode: 'STORAGE_FAILED' };
      const { status, report } = result;
      const lastEvent = number({ type: 'run_finished', status, outcome: report?.outcome ?? null });
      // Still active while this retries, so an open page learns the result by itself. The agent
      // and the shop have ended, and the approval gate has closed, so nothing can run again.
      const saved = await this.#saveResult(id, { ...result, lastEvent });
      this.#active.delete(id);
      freePlace();
      this.#notify(id);
      const { errorCode } = result;
      const { stopReason = null } = report ?? {};
      log(JSON.stringify({ run: id, status, errorCode, saved, stopReason, ...summarizeEvents(events) }));
    };
    this.#active.set(id, { run, cancel: () => controller.abort(), finished: finish() });
  }

  /**
   * Saves the end of a run and tries again if that fails. Never rejects. False if it was given
   * up: the saved run then stays unfinished until the next start of the backend ends it.
   */
  async #saveResult(id: string, result: FinishedRun): Promise<boolean> {
    const { store, saveRetryDelaysMs: delays = SAVE_RETRY_DELAYS_MS } = this.#options;
    for (let attempt = 0; ; attempt++) {
      try {
        if (attempt > 0) {
          // An attempt can succeed although its answer was lost. It must not be repeated then.
          const run = await store.getRun(id);
          if (run?.finishedAt === result.lastEvent.at) return true;
          if (!run || run.finishedAt) {
            console.error(`The result of ${id} was not saved: the run is missing or was ended by someone else.`);
            return false;
          }
        }
        await store.finishRun(id, result);
        return true;
      } catch (error) {
        console.error(`Saving the result of ${id} failed (attempt ${attempt + 1} of ${delays.length + 1}):`, error);
        const delay = delays[attempt];
        if (delay === undefined) {
          console.error(`Gave up saving the result of ${id}. It stays unfinished until the backend restarts.`);
          return false;
        }
        await wait(delay);
      }
    }
  }

  isActive(runId: string): boolean {
    return this.#active.has(runId);
  }

  /** Calls the listener whenever something new was saved, or the run ended. Returns "stop". */
  subscribe(runId: string, listener: () => void): () => void {
    const listeners = this.#listeners.get(runId) ?? new Set();
    this.#listeners.set(runId, listeners.add(listener));
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#listeners.delete(runId);
    };
  }

  #notify(runId: string): void {
    this.#listeners.get(runId)?.forEach((listener) => listener());
  }

  /** Passes the user's answer to the run's approval gate. Null if the run is not active. */
  decide(runId: string, input: unknown): DecisionResult | null {
    return this.#active.get(runId)?.run.decide(input) ?? null;
  }

  /** False if the run is not active. The run then ends by itself and keeps its evidence. */
  cancel(runId: string): boolean {
    const active = this.#active.get(runId);
    active?.cancel();
    return active !== undefined;
  }

  /** Resolves when the run has ended and its result is saved. Never rejects. */
  async finished(runId: string): Promise<void> {
    await this.#active.get(runId)?.finished;
  }
}
