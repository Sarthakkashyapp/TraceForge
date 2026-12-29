import { BackendPanel } from '@/components/backend-panel';

export default function HomePage() {
  return (
    <main className="mx-auto max-w-4xl px-5 py-12 sm:py-16">
      <header className="mb-10">
        <h1 className="text-3xl font-semibold tracking-tight text-zinc-50">TraceForge</h1>
        <p className="mt-3 max-w-2xl text-lg leading-relaxed">
          Finds API bugs that appear only when several requests are combined, then proves them with
          a short sequence in which every step is needed.
        </p>
        <p className="mt-3 max-w-2xl text-sm text-zinc-400">
          Gemini suspects a bug. Our own code proves it, by repeating it in three new shops.
        </p>
      </header>
      <BackendPanel />
    </main>
  );
}
