import type { ShopEndpoint } from '@/lib/api';

export function EndpointTable({ endpoints }: { endpoints: ShopEndpoint[] }) {
  return (
    <section aria-labelledby="endpoints-heading">
      <h2 id="endpoints-heading" className="text-lg font-medium text-zinc-50">
        Mock shop API
      </h2>
      <p className="mt-1 text-sm text-zinc-400">
        The only API TraceForge tests. It runs in a private sandbox.
      </p>
      <ul className="mt-4 divide-y divide-zinc-800 border-y border-zinc-800">
        {endpoints.map((endpoint) => (
          <li
            key={endpoint.id}
            className="grid gap-x-4 gap-y-1 py-3 text-sm sm:grid-cols-[4rem_15rem_1fr_auto]"
          >
            <span className="font-mono text-sky-300">{endpoint.method}</span>
            <code className="break-all text-zinc-100">{endpoint.path}</code>
            <span>{endpoint.summary}</span>
            <span className="text-zinc-400">
              {endpoint.changesState ? 'Changes data' : 'Read only'}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
