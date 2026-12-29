'use client';

import { useCallback, useEffect, useState } from 'react';
import { isFinished, type Run, type TimelineEntry } from './run-types';
import { ApiError, describeError, eventsUrl, fetchRun } from './runs';

const RETRY_EVERY_MS = 3_000;
/** Events after which the saved run has changed. The others only add to the timeline. */
const CHANGES_RUN = new Set(['approval_requested', 'approval_decided', 'run_finished']);

export interface RunView {
  run: Run | null;
  events: TimelineEntry[];
  connection: 'connecting' | 'live' | 'reconnecting' | 'ended';
  /** The backend does not know this run, for example after a restart. */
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
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let left = false;
    /** The stream showed the end, but the final state may still have to be loaded. */
    let sawEnd = false;
    setView(EMPTY);

    const patch = (changes: Partial<RunView>) => {
      if (!left) setView((current) => ({ ...current, ...changes }));
    };

    /** Loads the saved state, and opens the stream again unless everything is known. */
    const load = async () => {
      clearTimeout(timer);
      const run = await refresh();
      if (left || run === 'missing') return;
      if (run === null) timer = setTimeout(load, RETRY_EVERY_MS);
      else if (sawEnd) patch({ connection: 'ended' });
      else if (!source) open();
    };

    const open = () => {
      const stream = new EventSource(eventsUrl(id));
      source = stream;
      stream.onopen = () => patch({ connection: 'live' });
      stream.onmessage = ({ data }) => {
        const entry = JSON.parse(data) as TimelineEntry;
        setView((current) => {
          // A new stream starts from the beginning, so known events are skipped.
          const last = current.events.at(-1)?.number ?? 0;
          return entry.number <= last ? current : { ...current, events: [...current.events, entry] };
        });
        if (entry.event.type === 'run_finished') {
          sawEnd = true;
          stream.close();
        }
        if (CHANGES_RUN.has(entry.event.type)) void load();
      };
      stream.onerror = () => {
        if (left || sawEnd) return;
        patch({ connection: 'reconnecting' });
        // The browser reconnects by itself unless the backend refused the stream.
        if (stream.readyState !== EventSource.CLOSED) return;
        source = null;
        timer = setTimeout(async () => {
          const run = await refresh();
          if (left || run === 'missing') return;
          // Finished, and the backend has nothing more to send.
          if (run && isFinished(run.status)) sawEnd = true;
          void load();
        }, RETRY_EVERY_MS);
      };
    };

    void load();
    return () => {
      left = true;
      clearTimeout(timer);
      source?.close();
    };
  }, [id, refresh]);

  return { ...view, refresh };
}
