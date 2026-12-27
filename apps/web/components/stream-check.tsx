'use client';

import { useEffect, useRef, useState } from 'react';
import { API_URL } from '@/lib/api';
import { Button } from './button';

type StreamState = 'idle' | 'running' | 'done' | 'stopped' | 'error';

const messages: Record<StreamState, string> = {
  idle: 'Not started.',
  running: 'Receiving live events.',
  done: 'Finished. Every event arrived.',
  stopped: 'Stopped by you.',
  error: 'The connection was lost.',
};

export function StreamCheck() {
  const [state, setState] = useState<StreamState>('idle');
  const [progress, setProgress] = useState({ tick: 0, of: 20 });
  const source = useRef<EventSource | null>(null);

  const finish = (next: StreamState) => {
    source.current?.close();
    source.current = null;
    setState(next);
  };

  const start = () => {
    source.current?.close();
    const events = new EventSource(`${API_URL}/api/stream-check`);
    source.current = events;
    setProgress({ tick: 0, of: 20 });
    setState('running');
    events.addEventListener('tick', (event) => setProgress(JSON.parse(event.data)));
    events.addEventListener('done', () => finish('done'));
    // Closing here stops EventSource from silently starting the test again.
    events.addEventListener('error', () => finish('error'));
  };

  useEffect(() => () => source.current?.close(), []);

  return (
    <section aria-labelledby="stream-heading">
      <h2 id="stream-heading" className="text-lg font-medium text-zinc-50">
        Live connection test
      </h2>
      <p className="mt-1 text-sm text-zinc-400">
        Checks that the backend can send live progress to this page, one event per second.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-4">
        {state === 'running' ? (
          <Button onClick={() => finish('stopped')}>Stop</Button>
        ) : (
          <Button onClick={start}>{state === 'idle' ? 'Start test' : 'Run again'}</Button>
        )}
        <progress
          aria-label="Events received"
          value={progress.tick}
          max={progress.of}
          className="h-2 w-48 accent-emerald-400"
        />
        <span className="font-mono text-sm tabular-nums text-zinc-100">
          {progress.tick}/{progress.of}
        </span>
        <p role="status" className="text-sm">
          {messages[state]}
        </p>
      </div>
    </section>
  );
}
