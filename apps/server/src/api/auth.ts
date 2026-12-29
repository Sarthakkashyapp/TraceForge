import { verifyToken } from '@clerk/backend';
import type { RequestHandler, Response } from 'express';

export interface AuthOptions {
  /** Clerk's public key. It can only check tokens, not create them. Undefined refuses everyone. */
  jwtKey: string | undefined;
  /** The only website whose sign-ins count. */
  webOrigin: string;
}

const refuse = (res: Response, status: number, code: string, message: string) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ error: { code, message } });
};

/**
 * Lets a request pass only with a valid Clerk session token, sent as "Authorization: Bearer …".
 * The token is checked here with the public key, without asking Clerk over the network.
 *
 * This says who the user is, and nothing more. It does not approve a plan.
 */
export function requireUser({ jwtKey, webOrigin }: AuthOptions): RequestHandler {
  return async (req, res, next) => {
    if (!jwtKey) {
      return refuse(res, 503, 'SIGN_IN_NOT_CONFIGURED', 'Sign-in is not set up on the backend.');
    }
    const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    // The reason is never sent or logged: it can quote the token.
    const claims = token
      ? await verifyToken(token, { jwtKey, authorizedParties: [webOrigin] }).catch(() => null)
      : null;
    // Clerk also accepts custom tokens, which have no session, and sign-ins with open tasks.
    if (!claims?.sub || !claims.sid || claims.sts === 'pending') {
      return refuse(res, 401, 'NOT_SIGNED_IN', 'Sign in to continue.');
    }
    res.locals.userId = claims.sub;
    next();
  };
}

/** The signed-in user. Only `requireUser` sets it, so it never comes from the request itself. */
export function currentUser(res: Response): string {
  const { userId } = res.locals;
  if (typeof userId !== 'string') throw new Error('This route does not check who the user is.');
  return userId;
}
