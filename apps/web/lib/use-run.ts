'use client';

import { useCallback, useEffect, useState } from 'react';
import { isFinished, type Run, type TimelineEntry } from './run-types';
import { ApiError, describeError, fetchRun, followEvents } from './runs';

const RETRY_EVERY_MS = 3_000;
const CONTINUE_AFTER_MS = 500;
/** Events after which the saved run has changed. The others only add to the timeline. */
const CHANGES_RUN = new Set(['approval_requested', 'approval_decided']);

export interface RunView {
  run: Run | null;
  events: TimelineEntry[];
  connection: 'connecting' | 'live' | 'reconnecting' | 'ended';
  /** The run belongs to somebody else or is gone. The backend does not say which. */
  missing: boolean;
  /** Why the newest state could not be loaded. The page keeps trying. */
  problem: string | null;
}

const EMPTY: RunView = { run: null, events: [], connection: 'connecting', missing: false, problem: null };

/** Follows one run: its events live, and its saved state whenever that changes. */
export function useRun(id: string) {
  const [view, setView] = useState<RunView>(EMPTY);

  const refresh = useCallback(async () => {
    try {
      const run = await fetchRun(id);
      setView((current) => ({ ...current, run, problem: null }));
      return run;
    } catch (error) {
      const missing = error instanceof ApiError && error.status === 404;
      setView((current) => ({ ...current, missing, problem: missing ? null : describeError(error) }));
      return missing ? 'missing' : null;
    }
  }, [id]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let lastNumber = 0;
    /** The last event was seen, but the final state may still have to be loaded. */
    let sawEnd = false;
    setView(EMPTY);

    const patch = (changes: Partial<RunView>) => {
      if (!signal.aborted) setView((current) => ({ ...current, ...changes }));
    };
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
      });
    /** Loads the saved state, and keeps trying. Null if the run is missing or the page was left. */
    const load = async (): Promise<Run | null> => {
      while (!signal.aborted) {
        const run = await refresh();
        if (run === 'missing') return null;
        if (run) return run;
        await pause(RETRY_EVERY_MS);
      }
      return null;
    };
    const onEntry = (entry: TimelineEntry) => {
      if (signal.aborted || entry.number <= lastNumber) return;
      lastNumber = entry.number;
      setView((current) => ({ ...current, events: [...current.events, entry] }));
      if (entry.event.type === 'run_finished') sawEnd = true;
      else if (CHANGES_RUN.has(entry.event.type)) void load();
    };

    const follow = async () => {
      for (;;) {
        const run = await load();
        if (!run || signal.aborted) return;
        if (sawEnd) {
          if (isFinished(run.status)) return patch({ connection: 'ended' });
          // The end of the run could not be saved. Ask again, but slowly.
          sawEnd = false;
          await pause(RETRY_EVERY_MS);
        }
        try {
          const onOpen = () => patch({ connection: 'live' });
          sawEnd = (await followEvents(id, lastNumber, { signal, onOpen, onEntry })) || sawEnd;
          // Long streams end on purpose, so that the next one shows a new token.
          if (!sawEnd) await pause(CONTINUE_AFTER_MS);
        } catch {
          patch({ connection: 'reconnecting' });
          await pause(RETRY_EVERY_MS);
        }
      }
    };
    void follow();
    return () => controller.abort();
  }, [id, refresh]);

  return { ...view, refresh };
}
