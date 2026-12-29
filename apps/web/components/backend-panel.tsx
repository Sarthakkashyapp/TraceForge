'use client';

import { useBackend, type BackendState } from '@/lib/use-backend';
import { Button } from './button';
import { Dashboard } from './dashboard';
import { EndpointTable } from './endpoint-table';
import { SignInGate } from './sign-in-gate';

const statusText: Record<BackendState['status'], string> = {
  connecting: 'Connecting to the backend…',
  waking: 'Waking up the backend. This can take about a minute.',
  ready: 'Backend connected',
  error: 'Backend unavailable',
};
const statusColor: Record<BackendState['status'], string> = {
  connecting: 'bg-zinc-500 motion-safe:animate-pulse',
  waking: 'bg-amber-400 motion-safe:animate-pulse',
  ready: 'bg-emerald-400',
  error: 'bg-red-400',
};

export function BackendPanel() {
  const { state, retry } = useBackend();

  return (
    <div className="space-y-10">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3">
        <span aria-hidden className={`size-2.5 rounded-full ${statusColor[state.status]}`} />
        <p role="status" className="text-sm text-zinc-100">
          {statusText[state.status]}
          {state.status === 'error' && `: ${state.message}`}
        </p>
        {state.status === 'error' && (
          <span className="ml-auto">
            <Button onClick={retry}>Try again</Button>
          </span>
        )}
      </div>

      {state.status === 'ready' && (
        <>
          <SignInGate>
            <Dashboard />
          </SignInGate>
          <EndpointTable endpoints={state.endpoints} />
        </>
      )}
    </div>
  );
}
