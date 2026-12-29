import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { currentUser, requireUser } from '../src/api/auth.js';
import { loadConfig } from '../src/config.js';
import { createToken, encode, strangerKeys, TEMPLATE_TOKEN, TEST_JWT_KEY } from './clerk-tokens.js';

const ORIGIN = 'https://traceforge.example';
const seconds = (offset: number) => Math.floor(Date.now() / 1000) + offset;

afterEach(() => void vi.restoreAllMocks());

async function useAuth(jwtKey: string | undefined = TEST_JWT_KEY) {
  const app = express();
  app.use(requireUser({ jwtKey, webOrigin: ORIGIN }));
  app.use((req, res) => void res.json({ user: currentUser(res) }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => void server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return async (authorization?: string, path = '') => {
    const response = await fetch(url + path, { headers: { ...(authorization !== undefined && { authorization }) } });
    return { status: response.status, body: await response.json() };
  };
}

const NOT_SIGNED_IN = { status: 401, body: { error: { code: 'NOT_SIGNED_IN', message: 'Sign in to continue.' } } };

describe('sign-in check', () => {
  it('accepts a valid token and takes the user only from it', async () => {
    const ask = await useAuth();
    const token = createToken('user_anna', ORIGIN);
    expect(await ask(`Bearer ${token}`, '?userId=user_ben&sub=user_ben')).toEqual({
      status: 200,
      body: { user: 'user_anna' },
    });
  });

  const unsigned = (header: object) => {
    const claims = { sub: 'user_1', sid: 's', azp: ORIGIN, iat: seconds(0), nbf: seconds(-5), exp: seconds(60) };
    return `${encode({ typ: 'JWT', kid: 'test', cat: 'cl_B7d4PD111AAA', ...header })}.${encode(claims)}.`;
  };
  const changed = () => {
    const [header, , signature] = createToken('user_1', ORIGIN).split('.');
    const claims = { sub: 'user_admin', sid: 's', azp: ORIGIN, iat: seconds(0), nbf: seconds(-5), exp: seconds(60) };
    return `${header}.${encode(claims)}.${signature}`;
  };
  const refused: [name: string, token: () => string][] = [
    ['an expired token', () => createToken('user_1', ORIGIN, { claims: { exp: seconds(-30) } })],
    ['a token that is not valid yet', () => createToken('user_1', ORIGIN, { claims: { nbf: seconds(60) } })],
    ['a token without an end', () => createToken('user_1', ORIGIN, { claims: { exp: undefined } })],
    ['a token signed by somebody else', () => createToken('user_1', ORIGIN, { privateKey: strangerKeys.privateKey })],
    ['a changed token', changed],
    ['a token without a signature', () => `${unsigned({ alg: 'none' })}AAAA`],
    ['a token for another website', () => createToken('user_1', 'https://evil.example')],
    ['a token without a website', () => createToken('user_1', ORIGIN, { claims: { azp: undefined } })],
    ['a token without a user', () => createToken('user_1', ORIGIN, { claims: { sub: undefined } })],
    ['a token without a session', () => createToken('user_1', ORIGIN, { claims: { sid: undefined } })],
    [
      'a custom token without a session',
      () => createToken('user_1', ORIGIN, { header: { cat: TEMPLATE_TOKEN }, claims: { sid: undefined } }),
    ],
    ['an unfinished sign-in', () => createToken('user_1', ORIGIN, { claims: { sts: 'pending' } })],
    ['nonsense', () => 'a.b.c'],
  ];
  it.each(refused)('refuses %s, always with the same answer', async (_name, token) => {
    const log = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
    const ask = await useAuth();
    expect(await ask(`Bearer ${token()}`)).toEqual(NOT_SIGNED_IN);
    for (const spy of log) expect(spy).not.toHaveBeenCalled();
  });

  it('refuses a missing or unusual header', async () => {
    const ask = await useAuth();
    const token = createToken('user_1', ORIGIN);
    for (const header of [undefined, '', 'Bearer', token, `Basic ${token}`, `Bearer ${token}, Bearer ${token}`]) {
      expect(await ask(header), header).toEqual(NOT_SIGNED_IN);
    }
  });

  it('refuses everyone if no key is set', async () => {
    const app = await useAuth('');
    expect(await app(`Bearer ${createToken('user_1', ORIGIN)}`)).toMatchObject({
      status: 503,
      body: { error: { code: 'SIGN_IN_NOT_CONFIGURED' } },
    });
  });

  it('never asks the network', async () => {
    const ask = await useAuth();
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      urls.push(String(url));
      return realFetch(url, init);
    });
    onTestFinished(() => void vi.unstubAllGlobals());
    await ask(`Bearer ${createToken('user_1', ORIGIN)}`);
    expect(urls).toHaveLength(1);
  });
});

describe('the Clerk key setting', () => {
  it('may span lines, use written line breaks, or be one line', () => {
    const forms = [
      TEST_JWT_KEY,
      TEST_JWT_KEY.replaceAll('\n', '\\n'),
      TEST_JWT_KEY.replaceAll('\n', ' '),
      TEST_JWT_KEY.replace(/-----[A-Z ]+-----|\n/g, ''),
    ];
    for (const CLERK_JWT_KEY of forms) expect(loadConfig({ CLERK_JWT_KEY }).CLERK_JWT_KEY).toBe(TEST_JWT_KEY);
    expect(loadConfig({ CLERK_JWT_KEY: ' ' }).CLERK_JWT_KEY).toBeUndefined();
  });

  it('refuses a secret or a damaged key without repeating it', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const secret = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    for (const CLERK_JWT_KEY of [secret, 'sk_test_abcdefghijklmnop', TEST_JWT_KEY.slice(0, 200)]) {
      let message = '';
      try {
        loadConfig({ CLERK_JWT_KEY });
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain('Must be the PEM public key from Clerk');
      expect(message).not.toContain(CLERK_JWT_KEY.split('\n').at(1) ?? CLERK_JWT_KEY);
    }
  });
});
