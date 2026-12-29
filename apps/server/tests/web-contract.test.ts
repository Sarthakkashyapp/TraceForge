import { expect, it } from 'vitest';
import type { Run, TimelineEntry } from '../../web/lib/run-types.js';
import { describeLimits } from '../src/policy/approval-gate.js';
import { summarizeEvents } from '../src/runs/run-metrics.js';
import type { StoredEvent, StoredRun } from '../src/store/run-store.js';

/** The type check fails here if the backend sends something the dashboard does not expect. */
const runForWeb = (run: StoredRun): Run => ({
  ...run,
  limitTexts: run.approval ? describeLimits(run.approval.scope) : [],
  metrics: summarizeEvents([]),
});
const eventForWeb = (entry: StoredEvent): TimelineEntry => entry;

it('the dashboard types fit what the backend sends', () => {
  expect([runForWeb, eventForWeb]).toHaveLength(2);
});
