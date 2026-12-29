'use client';

import { useEffect, useState } from 'react';
import type { Approval } from '@/lib/run-types';
import { decidePlan, describeError } from '@/lib/runs';
import { Button } from './button';

const DECIDED: Record<Exclude<Approval['status'], 'pending'>, string> = {
  approved: 'You approved this plan.',
  rejected: 'You rejected this plan. Nothing was tested.',
  expired: 'This plan expired before it was approved. Nothing was tested.',
  cancelled: 'The investigation was stopped before a decision. Nothing was tested.',
};

/** Only information: the backend decides when the time is over. */
function TimeLeft({ until }: { until: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((Date.parse(until) - now) / 1_000));
  return (
    <span className="text-sm tabular-nums text-zinc-400">
      Expires in {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </span>
  );
}

interface ApprovalPanelProps {
  runId: string;
  approval: Approval;
  limitTexts: string[];
  active: boolean;
  onDecided: () => void;
}

export function ApprovalPanel({ runId, approval, limitTexts, active, onDecided }: ApprovalPanelProps) {
  const [sending, setSending] = useState<'approve' | 'reject' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { plan, scope, status } = approval;
  const pending = status === 'pending';

  const decide = async (decision: 'approve' | 'reject') => {
    setSending(decision);
    setProblem(null);
    try {
      await decidePlan(runId, approval, decision);
      // The buttons stay off. The event about the decision then loads the new state.
    } catch (error) {
      setProblem(describeError(error));
      setSending(null);
    }
    onDecided();
  };

  const content = (
    <div className="grid gap-6 md:grid-cols-2">
      <div>
        <h3 className="font-medium text-zinc-100">Plan, written by Gemini</h3>
        <p className="mt-2 text-sm">{plan.objective}</p>
        <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm marker:text-zinc-500">
          {plan.steps.map((step, index) => (
            <li key={index}>
              <code className="text-sky-300">{step.operationId}</code> as {step.actor}
              <span className="block text-zinc-400">{step.purpose}</span>
            </li>
          ))}
        </ol>
      </div>
      <div>
        <h3 className="font-medium text-zinc-100">What you allow, enforced by the backend</h3>
        <ul className="mt-2 space-y-1.5 text-sm">
          {scope.operations.map((operation) => (
            <li key={operation.operationId}>
              <code className="break-all text-zinc-100">
                {operation.method} {operation.path}
              </code>
              <span className="block text-zinc-400">
                At most {operation.maxRequests} times while testing.{' '}
                {operation.changesState && <strong className="font-medium text-amber-200">Changes data.</strong>}
              </span>
            </li>
          ))}
        </ul>
        <ul className="mt-4 list-disc space-y-1.5 pl-5 text-sm marker:text-zinc-500">
          {scope.rules.map((rule) => (
            <li key={rule.id}>Rule: {rule.description}</li>
          ))}
          <li>Users: {scope.actors.join(', ')}.</li>
          {limitTexts.map((text) => (
            <li key={text}>{text}</li>
          ))}
          <li>Gemini may change the order, values and number of requests within these limits.</li>
        </ul>
      </div>
    </div>
  );

  if (!pending) {
    return (
      <details className="rounded-lg border border-zinc-800 p-4">
        <summary className="cursor-pointer text-zinc-100">Plan: {DECIDED[status]}</summary>
        <div className="mt-4">{content}</div>
      </details>
    );
  }
  return (
    <section aria-labelledby="approval-heading" className="rounded-lg border border-amber-400/60 p-4">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="approval-heading" className="text-lg font-medium text-zinc-50">
          Approve the plan?
        </h2>
        {active && <TimeLeft until={approval.expiresAt} />}
      </div>
      {content}
      <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-zinc-800 pt-4">
        <Button variant="primary" disabled={!active || sending !== null} onClick={() => decide('approve')}>
          {sending === 'approve' ? 'Approving…' : 'Approve and test'}
        </Button>
        <Button disabled={!active || sending !== null} onClick={() => decide('reject')}>
          {sending === 'reject' ? 'Rejecting…' : 'Reject'}
        </Button>
        <p className="text-sm text-zinc-400">No shop exists and no request is sent before you approve.</p>
      </div>
      {problem && (
        <p role="alert" className="mt-3 text-sm text-red-200">
          {problem}
        </p>
      )}
    </section>
  );
}
