import { expect, it } from 'vitest';
import type { Run, TimelineEntry } from '../../web/lib/run-types.js';
import { showRun } from '../src/api/runs.js';
import type { StoredEvent, StoredRun } from '../src/store/run-store.js';

/** The type check fails here if the backend sends something the dashboard does not expect. */
const runForWeb = (run: StoredRun, events: StoredEvent[]): Run => showRun(run, events);
const eventForWeb = (entry: StoredEvent): TimelineEntry => entry;

it('the dashboard types fit what the backend sends', () => {
  expect([runForWeb, eventForWeb]).toHaveLength(2);
});
