import { duration, OUTCOME_TEXT, rupees, stopText } from '@/lib/format';
import type { Finding, Metrics, Outcome, Proof, Report } from '@/lib/run-types';

const banner: Record<Outcome, string> = {
  bug_verified: 'border-red-400 bg-red-950/50',
  violation_not_verified: 'border-amber-400 bg-amber-950/40',
  no_violation_found: 'border-emerald-400 bg-emerald-950/40',
  inconclusive: 'border-zinc-500 bg-zinc-900',
};
const RULE_TEXT: Record<string, string> = {
  passed: 'Held when tested',
  violated: 'Broken',
  unknown: 'Unknown',
  not_tested: 'Not tested',
};
const INCOMPLETE: Record<string, string> = {
  replay_limit: 'the replay limit was reached',
  request_limit: 'the request limit was reached',
  inconclusive_replay: 'a replay gave no clear answer',
  cancelled: 'the run was stopped',
};
const cell = 'py-2 pr-4 text-left align-top';

function ProofView({ proof }: { proof: Proof }) {
  const { verification, steps, removals, minimization, incompleteReason } = proof;
  const removed = removals.filter(({ outcome }) => outcome === 'reproduced');
  return (
    <div className="mt-5 space-y-6">
      {steps.length > 0 && (
        <div>
          <h4 className="font-medium text-zinc-100">
            {minimization === 'one_minimal' ? 'Minimal failing sequence' : 'Failing sequence'}
          </h4>
          <p className="mt-1 text-sm text-zinc-400">
            {minimization === 'one_minimal'
              ? 'Leaving out any single step makes the failure disappear. The numbers are those of the original run.'
              : `Some steps may be unnecessary, because ${INCOMPLETE[incompleteReason ?? ''] ?? 'the search ended early'}.`}
          </p>
          <ol className="mt-3 space-y-2">
            {steps.map((step) => (
              <li key={step.step} className="flex gap-3 rounded-md bg-zinc-900 px-3 py-2 text-sm">
                <span className="shrink-0 text-zinc-400">Step {step.step}</span>
                <div className="min-w-0">
                  <code className="break-all text-zinc-100">
                    {step.method} {step.path}
                  </code>
                  {step.body != null && (
                    <code className="block break-all text-xs text-zinc-400">{JSON.stringify(step.body)}</code>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
      {removals.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-zinc-100">
            Shortening: {removals.length} attempts, {removed.length} {removed.length === 1 ? 'step' : 'steps'} removed
          </summary>
          <ul className="mt-2 space-y-1">
            {removals.map(({ step, operationId, outcome }, index) => (
              <li key={index}>
                Without step {step} (<code>{operationId}</code>):{' '}
                {outcome === 'reproduced'
                  ? 'still fails, so the step was removed'
                  : outcome === 'not_reproduced'
                    ? 'no failure, so the step is needed'
                    : 'no clear answer, so the step was kept'}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div>
        <h4 className="font-medium text-zinc-100">
          Final replays: {verification.reproduced} of {verification.required} reproduced the failure
        </h4>
        <p className="mt-1 text-sm text-zinc-400">
          Each one ran in its own new shop. Different shops used: {verification.separateCopies}.
        </p>
        {verification.replays.length > 0 && (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-zinc-400">
                <tr>
                  <th className={cell}>Replay</th>
                  <th className={cell}>Result</th>
                  <th className={cell}>Refunded</th>
                  <th className={cell}>Answers</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800 border-t border-zinc-800">
                {verification.replays.map(({ number, outcome, violations: [violation], responses }) => (
                  <tr key={number}>
                    <td className={cell}>{number}</td>
                    <td className={cell}>{outcome.replaceAll('_', ' ')}</td>
                    <td className={cell}>
                      {violation ? `${rupees(violation.actual)} of ${rupees(violation.limit)} paid` : 'Not exceeded'}
                    </td>
                    <td className={`${cell} font-mono`}>{responses.map(({ status }) => status).join(' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

const LEVEL_TEXT: Record<Finding['level'], string> = {
  verified: 'Verified bug',
  observed: 'Observed once, not verified',
  suspected: 'Needs attention',
};

function FindingView({ finding }: { finding: Finding }) {
  return (
    <article className="border-l-2 border-red-400 pl-4">
      <p className="text-sm text-red-200">{LEVEL_TEXT[finding.level]}</p>
      <h3 className="mt-1 font-medium text-zinc-50">
        {finding.level === 'suspected' ? `Step ${finding.step}, ${finding.operationId}: ` : ''}
        {finding.text}
      </h3>
      {finding.level !== 'suspected' && finding.proof && <ProofView proof={finding.proof} />}
    </article>
  );
}

function Fact({ name, value, note }: { name: string; value: string; note?: string }) {
  return (
    <div>
      <dt className="text-sm text-zinc-400">{name}</dt>
      <dd className="mt-0.5 tabular-nums text-zinc-100">{value}</dd>
      {note && <dd className="text-xs text-zinc-400">{note}</dd>}
    </div>
  );
}

export function ReportView({ report, metrics }: { report: Report; metrics: Metrics }) {
  const { model, tools, errors } = metrics;
  const errorCounts = Object.entries(errors);
  return (
    <section aria-labelledby="report-heading" className="space-y-6">
      <div className={`rounded-lg border-l-4 p-4 ${banner[report.outcome]}`}>
        <h2 id="report-heading" className="text-xl font-semibold text-zinc-50">
          {OUTCOME_TEXT[report.outcome]}
        </h2>
        <p className="mt-1">{report.summary}</p>
        <p className="mt-1 text-sm text-zinc-400">{stopText(report.stopReason)}</p>
      </div>

      {report.findings.map((finding, index) => (
        <FindingView key={index} finding={finding} />
      ))}

      <div>
        <h3 className="font-medium text-zinc-100">Business rules</h3>
        <ul className="mt-2 space-y-2 text-sm">
          {report.rules.map((rule) => (
            <li key={rule.ruleId}>
              <strong className="font-medium text-zinc-100">{RULE_TEXT[rule.status] ?? rule.status}:</strong>{' '}
              {rule.description} {rule.reason}
            </li>
          ))}
        </ul>
      </div>

      {report.refunds.length > 0 && (
        <div>
          <h3 className="font-medium text-zinc-100">Every refund that was tried</h3>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-zinc-400">
                <tr>
                  <th className={cell}>Step</th>
                  <th className={cell}>Asked for</th>
                  <th className={cell}>Left before</th>
                  <th className={cell}>Shop&rsquo;s answer</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800 border-t border-zinc-800">
                {report.refunds.map((refund) => {
                  const wrong = refund.outcome === 'accepted' && refund.excess !== 'none' && refund.excess !== null;
                  return (
                    <tr key={refund.step} className={wrong ? 'text-red-200' : undefined}>
                      <td className={cell}>{refund.step}</td>
                      <td className={cell}>{rupees(refund.requestedAmount)}</td>
                      <td className={cell}>{rupees(refund.remainingBefore)}</td>
                      <td className={cell}>
                        {refund.outcome.replaceAll('_', ' ')}
                        {refund.response && ` (${refund.response.status})`}
                        {wrong && ', more than was left'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {report.limitations.length > 0 && (
        <div>
          <h3 className="font-medium text-zinc-100">Limitations</h3>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm marker:text-zinc-500">
            {report.limitations.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <h3 className="font-medium text-zinc-100">Run metrics</h3>
        <dl className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Fact name="Time, without your decision" value={duration(report.usage.durationMs)} />
          <Fact
            name="Gemini requests"
            value={String(model.count)}
            note={`average ${duration(model.averageMs)}, longest ${duration(model.maxMs)}`}
          />
          <Fact name="Tokens" value={model.tokens.toLocaleString('en-IN')} note={`${model.retries} retries`} />
          <Fact
            name="Tool calls"
            value={String(tools.count)}
            note={`average ${duration(tools.averageMs)}, longest ${duration(tools.maxMs)}`}
          />
        </dl>
        {errorCounts.length > 0 && (
          <p className="mt-3 text-sm text-zinc-400">
            Errors: {errorCounts.map(([code, count]) => `${code} × ${count}`).join(', ')}
          </p>
        )}
      </div>
    </section>
  );
}
