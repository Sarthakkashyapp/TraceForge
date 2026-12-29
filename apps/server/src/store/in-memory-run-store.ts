import type { RunEvidence } from '../engine/investigation.js';
import type { FinishedRun, NewRun, RunStore, StoredEvent, StoredRun } from './run-store.js';

interface Entry {
  run: StoredRun;
  events: StoredEvent[];
  evidence: RunEvidence | null;
}

/** A copy through JSON, exactly what a database column would keep. */
const copy = <Value>(value: Value): Value => JSON.parse(JSON.stringify(value)) as Value;

/** For tests and for running without a database. The history is lost when the process stops. */
export class InMemoryRunStore implements RunStore {
  readonly #entries = new Map<string, Entry>();
  readonly #maxRuns: number;

  /** Above maxRuns, the oldest finished runs are removed, so memory cannot fill up. */
  constructor(maxRuns = 50) {
    this.#maxRuns = maxRuns;
  }

  async createRun(run: NewRun): Promise<void> {
    if (this.#entries.has(run.id)) throw new Error('This run already exists.');
    this.#entries.set(run.id, {
      run: copy({
        ...run,
        status: 'planning',
        finishedAt: null,
        errorCode: null,
        approval: null,
        report: null,
      }),
      events: [],
      evidence: null,
    });
    for (const [id, entry] of this.#entries) {
      if (this.#entries.size <= this.#maxRuns) break;
      if (entry.run.finishedAt !== null) this.#entries.delete(id);
    }
  }

  async addEvent(...[runId, event, changes = {}]: Parameters<RunStore['addEvent']>): Promise<void> {
    const entry = this.#writable(runId, event);
    if (changes.approval && entry.run.approval && entry.run.approval.status !== 'pending') {
      throw new Error('This approval is already decided.');
    }
    entry.events.push(copy(event));
    Object.assign(entry.run, copy(changes));
  }

  async finishRun(runId: string, result: FinishedRun): Promise<void> {
    const entry = this.#writable(runId, result.lastEvent);
    const { status, errorCode, report, evidence, lastEvent } = copy(result);
    entry.events.push(lastEvent);
    entry.evidence = evidence;
    Object.assign(entry.run, { status, errorCode, report, finishedAt: lastEvent.at });
  }

  async getRun(runId: string): Promise<StoredRun | null> {
    return copy(this.#entries.get(runId)?.run ?? null);
  }

  async listRuns(limit: number) {
    return [...this.#entries.values()]
      .reverse()
      .slice(0, limit)
      .map(({ run: { id, bugs, createdAt, status, finishedAt, report } }) =>
        copy({ id, bugs, createdAt, status, finishedAt, outcome: report?.outcome ?? null }),
      );
  }

  async listEvents(runId: string, afterNumber = 0): Promise<StoredEvent[]> {
    const events = this.#entries.get(runId)?.events ?? [];
    return copy(events.filter(({ number }) => number > afterNumber));
  }

  async getEvidence(runId: string): Promise<RunEvidence | null> {
    return copy(this.#entries.get(runId)?.evidence ?? null);
  }

  #writable(runId: string, { number }: StoredEvent): Entry {
    const entry = this.#entries.get(runId);
    if (!entry) throw new Error('This run does not exist.');
    if (entry.run.finishedAt !== null) throw new Error('This run is already finished.');
    if (number <= (entry.events.at(-1)?.number ?? 0)) throw new Error('This event is out of order.');
    return entry;
  }
}
