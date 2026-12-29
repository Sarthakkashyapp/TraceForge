import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { identifyVisitor, UNKNOWN_VISITOR } from '../src/api/visitor.js';
import { loadConfig } from '../src/config.js';

const visitor = (headers: Record<string, string>, behindCloudflare = true, remoteAddress = '10.0.0.1') =>
  identifyVisitor({ headers, socket: { remoteAddress } } as unknown as IncomingMessage, behindCloudflare);
/** What Render adds for a request that Cloudflare passed on. */
const EDGE = '104.22.17.40';
const cloudflare = (address: string) =>
  visitor({ 'cf-connecting-ip': address, 'x-forwarded-for': `${address}, ${EDGE}` });

describe('who sent a request', () => {
  it('is the address from Cloudflare, or the connection where there is no proxy', () => {
    expect(cloudflare('198.51.100.1')).toBe('198.51.100.1');
    expect(visitor({ 'cf-connecting-ip': '198.51.100.1', 'x-forwarded-for': '203.0.113.9' }, false)).toBe('10.0.0.1');
    expect(visitor({}, false, '::ffff:127.0.0.1')).toBe('127.0.0.1');
  });

  it('is the /64 network for IPv6, however the address is written', () => {
    const home = '2001:db8:1:2::/64';
    expect(cloudflare('2001:db8:1:2::1')).toBe(home);
    expect(cloudflare('2001:0DB8:0001:0002:ffff:eeee:dddd:cccc')).toBe(home);
    expect(cloudflare('2001:db8:1:3::1')).not.toBe(home);
    expect(cloudflare('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(cloudflare('::1')).toBe('0:0:0:0::/64');
    expect(cloudflare('::ffff:198.51.100.1')).toBe('198.51.100.1');
  });

  it.each(['', 'nonsense', '198.51.100.1, 198.51.100.2', '198.51.100.1:80', 'fe80::1%eth0', '198.51.100.999'])(
    'is unknown for "%s", never taken from another header',
    (address) => {
      const headers = {
        'cf-connecting-ip': address,
        'x-forwarded-for': `203.0.113.9, ${EDGE}`,
        'true-client-ip': '203.0.113.8',
      };
      expect(visitor(headers)).toBe(UNKNOWN_VISITOR);
    },
  );

  it('is unknown if the Cloudflare header is missing, whatever the others say', () => {
    const headers = { 'x-forwarded-for': `203.0.113.9, ${EDGE}`, 'true-client-ip': '203.0.113.8' };
    expect(visitor(headers)).toBe(UNKNOWN_VISITOR);
  });

  it.each([
    ['nothing before it', '192.0.2.66'],
    ['an invented chain', `198.51.100.1, ${EDGE}, 192.0.2.66`],
    ['an invented chain with a private end', `198.51.100.1, ${EDGE}, 10.0.0.5, 192.0.2.66, 10.21.157.68`],
    ['an IPv6 sender', `198.51.100.1, ${EDGE}, 2001:db8::66`],
    ['a sender from Cloudflare WARP', `198.51.100.1, ${EDGE}, 104.28.1.1`],
    ['an unreadable end', `198.51.100.1, ${EDGE}, nonsense`],
    ['an empty end', `198.51.100.1, ${EDGE},`],
    ['only private addresses', '10.21.157.68'],
    ['no chain', ''],
  ])('does not believe CF-Connecting-IP when Cloudflare did not connect to Render: %s', (_name, chain) => {
    expect(visitor({ 'cf-connecting-ip': '198.51.100.1', 'x-forwarded-for': chain })).toBe(UNKNOWN_VISITOR);
  });

  it('accepts every way in which Cloudflare can connect to Render', () => {
    for (const end of [EDGE, `${EDGE}, 10.21.157.68`, '2606:4700::1', `192.0.2.66, ${EDGE}`]) {
      const headers = { 'cf-connecting-ip': '198.51.100.1', 'x-forwarded-for': `198.51.100.1, ${end}` };
      expect(visitor(headers)).toBe('198.51.100.1');
    }
  });

  it('trusts Cloudflare only on Render', () => {
    expect(loadConfig({ RENDER: 'true', DATABASE_URL: 'postgresql://x' }).RENDER).toBe(true);
    expect(loadConfig({}).RENDER).toBe(false);
    expect(loadConfig({ RENDER: 'false' }).RENDER).toBe(false);
  });
});
