'use client';

import { useState } from 'react';
import { errorText, STATUS_TEXT } from '@/lib/format';
import { isFinished } from '@/lib/run-types';
import { cancelRun, describeError } from '@/lib/runs';
import { useRun } from '@/lib/use-run';
import { ApprovalPanel } from './approval-panel';
import { Button } from './button';
import { ReportView } from './report-view';
import { Timeline } from './timeline';

interface RunPanelProps {
  id: string;
  /** A new run is being started. */
  busy: boolean;
  onAgain: (duplicateRefund: boolean) => void;
  onLeave: () => void;
}

export function RunPanel({ id, busy, onAgain, onLeave }: RunPanelProps) {
  const { run, events, connection, missing, problem, refresh } = useRun(id);
  const [stopping, setStopping] = useState(false);
  const [stopProblem, setStopProblem] = useState<string | null>(null);

  if (missing) {
    return (
      <section className="rounded-lg border border-zinc-800 bg-zinc-900 p-4">
        <p role="alert" className="mb-3 text-zinc-100">
          This investigation is not available. It may belong to another account, or the backend may have
          restarted.
        </p>
        <Button onClick={onLeave}>New investigation</Button>
      </section>
    );
  }
  if (!run) {
    return (
      <p role="status" className="text-sm">
        {problem ? `${problem} Trying again…` : 'Loading the investigation…'}
      </p>
    );
  }

  const finished = isFinished(run.status);
  const stop = async () => {
    setStopping(true);
    setStopProblem(null);
    try {
      await cancelRun(id);
    } catch (error) {
      setStopProblem(describeError(error));
      setStopping(false);
      void refresh();
    }
  };

  return (
    <div className="space-y-8">
      <section aria-label="Investigation" className="rounded-lg border border-zinc-800 bg-zinc-900 p-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <div>
            <p role="status" className="font-medium text-zinc-50">
              {stopping && !finished ? 'Stopping…' : STATUS_TEXT[run.status]}
            </p>
            <p className="mt-0.5 text-sm text-zinc-400">
              {run.bugs.duplicateRefund ? 'Buggy shop (bug on)' : 'Correct shop (bug off)'}
              {!finished && connection === 'reconnecting' && ' · Connection lost, reconnecting…'}
            </p>
          </div>
          <div className="ml-auto flex flex-wrap gap-2">
            {finished ? (
              <>
                <Button disabled={busy} onClick={() => onAgain(run.bugs.duplicateRefund)}>
                  {busy ? 'Starting…' : 'Run again'}
                </Button>
                <Button onClick={onLeave}>New investigation</Button>
              </>
            ) : (
              <Button variant="danger" disabled={stopping} onClick={stop}>
                Stop
              </Button>
            )}
          </div>
        </div>
        {run.errorCode && <p className="mt-3 text-sm text-red-200">{errorText(run.errorCode)}</p>}
        {(stopProblem || problem) && (
          <p role="alert" className="mt-3 text-sm text-red-200">
            {stopProblem ?? `${problem} Trying again…`}
          </p>
        )}
      </section>

      {run.report && <ReportView report={run.report} metrics={run.metrics} />}
      {run.approval && (
        <ApprovalPanel
          runId={id}
          approval={run.approval}
          limitTexts={run.limitTexts}
          active={!finished && !stopping}
          onDecided={refresh}
        />
      )}
      <Timeline events={events} active={!finished} />
    </div>
  );
}
