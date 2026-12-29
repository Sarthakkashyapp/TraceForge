import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';

/** Visitors without a usable address share one place, so hiding the address gains nothing. */
export const UNKNOWN_VISITOR = 'unknown';

/** The addresses Cloudflare connects from: https://www.cloudflare.com/ips (29 December 2026). */
const CLOUDFLARE_NETWORKS = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
];
/** Render's own machines. They may add themselves after the address that connected to Render. */
const PRIVATE_NETWORKS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8'];

function networkList(networks: string[]): (address: string) => boolean {
  const list = new BlockList();
  const family = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4');
  for (const network of networks) {
    const [address = '', prefix] = network.split('/');
    list.addSubnet(address, Number(prefix), family(address));
  }
  return (address) => list.check(address, family(address));
}
const isCloudflare = networkList(CLOUDFLARE_NETWORKS);
const isPrivate = networkList(PRIVATE_NETWORKS);

/**
 * Did Cloudflare hand this request to Render? Each proxy adds the address that connected to it
 * at the end of X-Forwarded-For, so the last public one was written by Render, not by the
 * sender. Everything before it may be invented and is not looked at.
 */
function cameThroughCloudflare(forwardedFor: string): boolean {
  const lastPublic = forwardedFor
    .split(',')
    .map((address) => address.trim())
    .findLast((address) => !isPrivate(address));
  return lastPublic !== undefined && isIP(lastPublic) !== 0 && isCloudflare(lastPublic);
}

/**
 * One key per visitor. An IPv4 address is one visitor. A home or phone usually gets a whole
 * IPv6 /64 network and can change its address inside it at will, so that network is one visitor.
 */
function groupAddress(address: string): string {
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6 || address.includes('%')) return UNKNOWN_VISITOR;
  // The URL parser writes every spelling of one IPv6 address in the same way.
  const [left = '', right] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const start = left ? left.split(':') : [];
  const end = right ? right.split(':') : [];
  const groups = [...start, ...Array<string>(8 - start.length - end.length).fill('0'), ...end];
  // An IPv4 address written as IPv6, "::ffff:1.2.3.4".
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    return groups
      .slice(6)
      .flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255])
      .join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * Says who sent a request, for the limits only. This is not a login.
 *
 * On Render, Cloudflare sets CF-Connecting-IP itself and refuses requests that already contain
 * it. Somebody who reached Render without Cloudflare could invent that header, so it only counts
 * if Render saw a Cloudflare address connect. Everyone else shares one place. Where there is no
 * proxy, all headers are ignored and the address of the connection counts.
 */
export function identifyVisitor(req: IncomingMessage, behindCloudflare: boolean): string {
  if (!behindCloudflare) return groupAddress(req.socket.remoteAddress ?? '');
  const forwardedFor = req.headers['x-forwarded-for'];
  if (typeof forwardedFor !== 'string' || !cameThroughCloudflare(forwardedFor)) return UNKNOWN_VISITOR;
  const header = req.headers['cf-connecting-ip'];
  // Node joins repeated headers with a comma, which is not an address.
  return groupAddress(typeof header === 'string' ? header.trim() : '');
}
