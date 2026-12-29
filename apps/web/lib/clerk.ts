/** Public by design: it only names our Clerk application. Undefined means sign-in is not set up. */
export const CLERK_KEY = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || undefined;
