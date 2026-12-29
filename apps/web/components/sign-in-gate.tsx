'use client';

import { ClerkFailed, ClerkLoading, SignInButton, SignUpButton, useAuth, UserButton } from '@clerk/nextjs';
import type { ReactNode } from 'react';
import { CLERK_KEY } from '@/lib/clerk';
import { Button } from './button';

/**
 * Shows its content to signed-in users only. This is for convenience, not protection: the
 * backend checks every request itself.
 */
export function SignInGate({ children }: { children: ReactNode }) {
  if (!CLERK_KEY) {
    return (
      <p role="alert" className="text-sm text-red-200">
        Sign-in is not set up for this website, so investigations are not available.
      </p>
    );
  }
  return <Gate>{children}</Gate>;
}

function Gate({ children }: { children: ReactNode }) {
  const { isSignedIn, userId } = useAuth();

  if (isSignedIn) {
    return (
      <div className="space-y-8">
        <div className="flex items-center justify-end gap-3 text-sm text-zinc-400">
          Your account
          <UserButton />
        </div>
        {/* The key throws away everything on the page when another user signs in. */}
        <div key={userId}>{children}</div>
      </div>
    );
  }
  return (
    <section aria-labelledby="sign-in-heading">
      <h2 id="sign-in-heading" className="text-lg font-medium text-zinc-50">
        Sign in to investigate
      </h2>
      <p className="mt-1 text-sm text-zinc-400">
        Each investigation uses a shared Gemini quota, so it needs an account.
      </p>
      <ClerkLoading>
        <p role="status" className="mt-4 text-sm">
          Loading sign-in…
        </p>
      </ClerkLoading>
      <ClerkFailed>
        <p role="alert" className="mt-4 text-sm text-red-200">
          Sign-in could not be loaded. Check your connection and reload the page.
        </p>
      </ClerkFailed>
      {isSignedIn === false && (
        <div className="mt-4 flex flex-wrap gap-3">
          <SignInButton mode="modal">
            <Button variant="primary">Sign in</Button>
          </SignInButton>
          <SignUpButton mode="modal">
            <Button>Create account</Button>
          </SignUpButton>
        </div>
      )}
    </section>
  );
}
