import { isIP } from 'node:net';
import { HoraeError } from '../../contracts/src/index.js';
import { NET_LIMITS, netHostAllowed } from '../../contracts/src/net.js';

/** RFC1918, loopback, link local, CGNAT, multicast and reserved ranges. */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a = -1, b = -1] = address.split('.').map((part) => Number(part));
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fe80') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
    return false;
  }
  // Not an IP at all: refuse rather than guess.
  return true;
}

/**
 * Every hop of a fetch is validated the same way: https only, no credentials,
 * no explicit port, no IP literal, and a host covered by the task grant.
 */
export function assertFetchTarget(raw: string, domains: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HoraeError('NET_URL_INVALID', 'Fetched URL is not valid');
  }
  if (url.href.length > NET_LIMITS.url)
    throw new HoraeError('NET_URL_TOO_LONG', 'Fetched URL exceeds the length limit');
  if (url.protocol !== 'https:')
    throw new HoraeError('NET_PROTOCOL_FORBIDDEN', 'Only https is fetched');
  if (url.username || url.password)
    throw new HoraeError('NET_CREDENTIALS_FORBIDDEN', 'Credentials in a URL are refused');
  if (url.port !== '' && url.port !== '443')
    throw new HoraeError('NET_PORT_FORBIDDEN', 'Only the default https port is fetched');
  const host = url.hostname.toLowerCase();
  if (isIP(host) !== 0)
    throw new HoraeError('NET_IP_LITERAL_FORBIDDEN', 'IP literals are refused; grant a host name');
  if (!netHostAllowed(host, domains))
    throw new HoraeError('NET_HOST_NOT_GRANTED', 'Host is not covered by the task network grant');
  return url;
}

export function assertResolvedAddresses(host: string, addresses: readonly string[]): void {
  if (!addresses.length) throw new HoraeError('NET_DNS_EMPTY', `No address resolved for ${host}`);
  for (const address of addresses)
    if (isPrivateAddress(address))
      throw new HoraeError(
        'NET_PRIVATE_ADDRESS',
        `${host} resolved to a non-public address (${address})`,
      );
}
