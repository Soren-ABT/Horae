import { describe, expect, it } from 'vitest';
import {
  assertFetchTarget,
  assertResolvedAddresses,
  isPrivateAddress,
} from '../packages/kernel/src/net-policy.js';
import { netHostAllowed } from '../packages/contracts/src/net.js';

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? 'NO_CODE';
  }
  return 'NO_ERROR';
};

describe('network policy', () => {
  it('matches exact and wildcard grants only', () => {
    expect(netHostAllowed('api.example.com', ['api.example.com'])).toBe(true);
    expect(netHostAllowed('api.example.com', ['example.com'])).toBe(false);
    expect(netHostAllowed('docs.example.com', ['*.example.com'])).toBe(true);
    expect(netHostAllowed('example.com', ['*.example.com'])).toBe(false);
    expect(netHostAllowed('evil-example.com', ['*.example.com'])).toBe(false);
  });

  it('accepts an https url inside the grant', () => {
    const url = assertFetchTarget('https://api.example.com/v1/data?x=1', ['api.example.com']);
    expect(url.hostname).toBe('api.example.com');
  });

  it('refuses plain http', () => {
    expect(codeOf(() => assertFetchTarget('http://api.example.com', ['api.example.com']))).toBe(
      'NET_PROTOCOL_FORBIDDEN',
    );
  });

  it('refuses credentials and explicit ports', () => {
    expect(
      codeOf(() => assertFetchTarget('https://user:pass@api.example.com', ['api.example.com'])),
    ).toBe('NET_CREDENTIALS_FORBIDDEN');
    expect(
      codeOf(() => assertFetchTarget('https://api.example.com:8443/x', ['api.example.com'])),
    ).toBe('NET_PORT_FORBIDDEN');
  });

  it('refuses ip literals and ungranted hosts', () => {
    expect(codeOf(() => assertFetchTarget('https://93.184.216.34/x', ['93.184.216.34']))).toBe(
      'NET_IP_LITERAL_FORBIDDEN',
    );
    expect(codeOf(() => assertFetchTarget('https://evil.test/x', ['api.example.com']))).toBe(
      'NET_HOST_NOT_GRANTED',
    );
  });

  it('classifies private and reserved addresses', () => {
    for (const address of [
      '10.0.0.1',
      '127.0.0.1',
      '192.168.1.1',
      '172.16.0.1',
      '172.31.255.255',
      '169.254.1.1',
      '100.64.0.1',
      '224.0.0.1',
      '::1',
      'fe80::1',
      'fd00::1',
    ])
      expect(isPrivateAddress(address)).toBe(true);
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])
      expect(isPrivateAddress(address)).toBe(false);
    expect(isPrivateAddress('not-an-ip')).toBe(true);
  });

  it('rejects a host that resolves to a private address', () => {
    expect(codeOf(() => assertResolvedAddresses('internal.example.com', []))).toBe('NET_DNS_EMPTY');
    expect(codeOf(() => assertResolvedAddresses('internal.example.com', ['10.1.2.3']))).toBe(
      'NET_PRIVATE_ADDRESS',
    );
    expect(() => assertResolvedAddresses('api.example.com', ['93.184.216.34'])).not.toThrow();
  });
});
