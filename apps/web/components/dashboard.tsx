'use client';

import { useEffect, useState } from 'react';
import { describeError, startRun } from '@/lib/runs';
import { Button } from './button';
import { RunPanel } from './run-panel';

/** The part after # is never sent to a server, so the private run ID stays in this browser. */
const readRunId = () => /^#run=(run_[0-9a-f-]{36})$/.exec(window.location.hash)?.[1] ?? null;

const SHOPS = [
  { bug: true, name: 'Buggy shop', text: 'Accepts a second refund for money that was already returned.' },
  { bug: false, name: 'Correct shop', text: 'Refuses it. A good tester must stay quiet here.' },
];

export function Dashboard() {
  const [runId, setRunId] = useState<string | null>(null);
  const [bug, setBug] = useState(true);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // Read after the first render, because the server does not know this part of the address.
  useEffect(() => {
    const sync = () => setRunId(readRunId());
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  const start = async (duplicateRefund: boolean) => {
    setStarting(true);
    setProblem(null);
    try {
      window.location.hash = `run=${await startRun(duplicateRefund)}`;
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setStarting(false);
    }
  };
  const leave = () => {
    setProblem(null);
    window.location.hash = '';
  };

  const problemText = problem && (
    <p role="alert" className="text-sm text-red-200">
      {problem}
    </p>
  );

  if (runId) {
    return (
      <>
        {problemText}
        <RunPanel key={runId} id={runId} busy={starting} onAgain={start} onLeave={leave} />
      </>
    );
  }
  return (
    <section aria-labelledby="start-heading">
      <h2 id="start-heading" className="text-lg font-medium text-zinc-50">
        New investigation
      </h2>
      <p className="mt-1 text-sm text-zinc-400">
        Choose the shop to test. The agent is never told which one it gets.
      </p>
      <fieldset className="mt-4 grid gap-3 sm:grid-cols-2" disabled={starting}>
        <legend className="sr-only">Shop to test</legend>
        {SHOPS.map((shop) => (
          <label
            key={shop.name}
            className="flex cursor-pointer gap-3 rounded-lg border border-zinc-700 p-4 has-checked:border-emerald-400 has-checked:bg-zinc-900 has-focus-visible:outline-2 has-focus-visible:outline-sky-400"
          >
            <input
              type="radio"
              name="shop"
              checked={bug === shop.bug}
              onChange={() => setBug(shop.bug)}
              className="mt-1 accent-emerald-400"
            />
            <span>
              <span className="block font-medium text-zinc-50">
                {shop.name} <span className="font-normal text-zinc-400">(bug {shop.bug ? 'on' : 'off'})</span>
              </span>
              <span className="mt-1 block text-sm">{shop.text}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="mt-4 flex flex-wrap items-center gap-4">
        <Button variant="primary" disabled={starting} onClick={() => start(bug)}>
          {starting ? 'Starting…' : problem ? 'Try again' : 'Start investigation'}
        </Button>
        {problemText}
      </div>
    </section>
  );
}
