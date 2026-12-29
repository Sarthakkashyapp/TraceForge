import { ClerkProvider } from '@clerk/nextjs';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { CLERK_KEY } from '@/lib/clerk';
import './globals.css';

export const metadata: Metadata = {
  title: 'TraceForge',
  description: 'Finds API bugs that appear only when several requests are combined.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-zinc-950 text-zinc-300 antialiased">
        {/* Without a key, Clerk would create a temporary account of its own. */}
        {CLERK_KEY ? <ClerkProvider publishableKey={CLERK_KEY}>{children}</ClerkProvider> : children}
      </body>
    </html>
  );
}
