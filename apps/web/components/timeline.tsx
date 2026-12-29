import { clockTime, duration, errorText, OUTCOME_TEXT, STATUS_TEXT, stopText } from '@/lib/format';
import type { Exchange, RunEvent, TimelineEntry } from '@/lib/run-types';

type Tone = 'normal' | 'good' | 'warning' | 'bad';
const dots: Record<Tone, string> = {
  normal: 'bg-zinc-500',
  good: 'bg-emerald-400',
  warning: 'bg-amber-400',
  bad: 'bg-red-400',
};

const TOOL_TEXT: Record<string, string> = {
  list_operations: 'Read the list of operations',
  get_workflow_state: 'Looked at the evidence so far',
  replay_workflow: 'Repeated the requests in a new shop',
  minimize_failure: 'Shortened and proved the failure',
};

function describeTool(event: Extract<RunEvent, { type: 'tool' }>): { tone: Tone; title: string; detail: string } {
  const time = duration(event.durationMs);
  if (!event.ok) {
    const fields = event.invalidFields?.length ? ` (${event.invalidFields.join(', ')})` : '';
    return { tone: 'warning', title: `${event.name} was refused`, detail: `${event.result}${fields}` };
  }
  if (event.exchange) {
    const { request, response } = event.exchange;
    const tone = response.status >= 500 ? 'bad' : 'normal';
    return { tone, title: `${request.method} ${request.path}`, detail: `${response.status} · ${time}` };
  }
  const shown = event.result === 'ok' ? time : `${event.result.replaceAll('_', ' ')} · ${time}`;
  const tone = event.result === 'verified' ? 'good' : 'normal';
  return { tone, title: TOOL_TEXT[event.name] ?? event.name, detail: shown };
}

function describe(event: RunEvent): { tone: Tone; title: string; detail?: string } {
  switch (event.type) {
    case 'decision': {
      const calls = event.toolCalls === 1 ? '1 tool call' : `${event.toolCalls} tool calls`;
      return {
        tone: 'normal',
        title: `Gemini answer ${event.number}`,
        detail: `${calls} · ${event.tokens.toLocaleString('en-IN')} tokens · ${duration(event.latencyMs)}`,
      };
    }
    case 'plan_invalid':
      return { tone: 'warning', title: `Plan ${event.attempt} was not valid`, detail: event.problems.join(' ') };
    case 'approval_requested':
      return { tone: 'warning', title: 'The plan needs your approval' };
    case 'approval_decided':
      return { tone: event.status === 'approved' ? 'good' : 'warning', title: `Plan ${event.status}` };
    case 'retry':
      return {
        tone: 'warning',
        title: 'Gemini request failed, trying again',
        detail: `${errorText(event.errorCode)} Waiting ${duration(event.waitMs)}.`,
      };
    case 'model_failed':
      return { tone: 'bad', title: 'Gemini request failed', detail: errorText(event.errorCode) };
    case 'tool':
      return describeTool(event);
    case 'fallback_proof':
      return { tone: 'normal', title: 'Our code starts the proof', detail: event.ruleId };
    case 'stopped':
      return {
        tone: event.errorCode ? 'bad' : 'normal',
        title: stopText(event.reason),
        ...(event.errorCode && { detail: errorText(event.errorCode) }),
      };
    case 'run_finished':
      return {
        tone: event.outcome === 'bug_verified' || event.outcome === 'no_violation_found' ? 'good' : 'warning',
        title: event.outcome ? OUTCOME_TEXT[event.outcome] : STATUS_TEXT[event.status],
      };
  }
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** Shop data and values from Gemini. React shows them as plain text. */
function ExchangeDetails({ exchange: { actor, request, response } }: { exchange: Exchange }) {
  const box = 'mt-1 max-h-72 overflow-auto rounded-md bg-zinc-900 p-3 font-mono text-xs text-zinc-200';
  return (
    <details className="mt-1 text-sm">
      <summary className="cursor-pointer text-zinc-400 hover:text-zinc-200">Request and response</summary>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        <div>
          <p className="text-zinc-400">Sent as {actor}</p>
          <pre className={box}>{request.body === undefined ? 'No body' : json(request.body)}</pre>
        </div>
        <div>
          <p className="text-zinc-400">Answer {response.status}</p>
          <pre className={box}>{json(response.body)}</pre>
        </div>
      </div>
    </details>
  );
}

export function Timeline({ events, active }: { events: TimelineEntry[]; active: boolean }) {
  return (
    <section aria-labelledby="timeline-heading">
      <h2 id="timeline-heading" className="text-lg font-medium text-zinc-50">
        Timeline
      </h2>
      {events.length === 0 && !active && <p className="mt-3 text-sm">No events were recorded.</p>}
      <ol className="mt-4 space-y-3">
        {events.map(({ number, at, event }) => {
          const { tone, title, detail } = describe(event);
          return (
            <li key={number} className="grid grid-cols-[4.5rem_auto_1fr] gap-x-3 text-sm">
              <time dateTime={at} className="font-mono text-xs leading-5 tabular-nums text-zinc-500">
                {clockTime(at)}
              </time>
              <span aria-hidden className={`mt-1.5 size-2 rounded-full ${dots[tone]}`} />
              <div className="min-w-0">
                <span className="break-words text-zinc-100">{title}</span>
                {detail && <span className="ml-2 break-words text-zinc-400">{detail}</span>}
                {event.type === 'tool' && event.exchange && <ExchangeDetails exchange={event.exchange} />}
              </div>
            </li>
          );
        })}
      </ol>
      {active && (
        <p className="mt-3 pl-[5.25rem] text-sm text-zinc-400 motion-safe:animate-pulse">Waiting for the next event…</p>
      )}
    </section>
  );
}
