import { generateKeyPairSync, sign } from 'node:crypto';

/** What Clerk puts in the header of a normal session token. */
const SESSION_TOKEN = 'cl_B7d4PD111AAA';
export const TEMPLATE_TOKEN = 'cl_B7d4PD222AAA';

const createKeys = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const keys = createKeys();
export const strangerKeys = createKeys();
/** The public half of a key pair made for this test run. No real Clerk account is involved. */
export const TEST_JWT_KEY = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString();

export const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

interface TokenOptions {
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  privateKey?: typeof keys.privateKey;
}

/** A session token like Clerk's, valid for one minute. */
export function createToken(
  userId: string,
  origin: string,
  { claims, header, privateKey = keys.privateKey }: TokenOptions = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  const content = [
    encode({ alg: 'RS256', typ: 'JWT', kid: 'test', cat: SESSION_TOKEN, ...header }),
    encode({ sub: userId, sid: 'sess_1', azp: origin, iat: now, nbf: now - 5, exp: now + 60, ...claims }),
  ].join('.');
  return `${content}.${sign('RSA-SHA256', Buffer.from(content), privateKey).toString('base64url')}`;
}
