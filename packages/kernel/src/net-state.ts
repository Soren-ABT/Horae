import { HoraeError } from '../../contracts/src/index.js';
import {
  NET_POLICY_VERSION,
  NetFetchRecordSchema,
  netHostAllowed,
  type NetFetchRecord,
  type NetGrant,
} from '../../contracts/src/net.js';
import { WEB_SEARCH_HOST } from '../../contracts/src/web-search.js';
import type { Store } from '../../storage/src/index.js';

export const NET_GRANT_KIND = 'network-grant';
export const NET_FETCH_KIND = 'net-fetch';

export function networkCapabilities(
  current: readonly string[],
  { domains, searchHost }: Pick<NetGrant, 'domains' | 'searchHost'>,
) {
  return [
    ...new Set([
      ...current.filter((name) => name !== 'net.search'),
      'net.fetch',
      ...(searchHost || netHostAllowed(WEB_SEARCH_HOST, domains) ? ['net.search'] : []),
    ]),
  ];
}

export function readNetGrant(store: Pick<Store, 'getRecord'>, taskId: string): NetGrant | null {
  const value = store.getRecord<unknown>(NET_GRANT_KIND, taskId);
  if (value === undefined) return null;
  return value as NetGrant;
}

export function writeNetGrant(
  store: Store,
  taskId: string,
  domains: readonly string[],
  authorizationVersion: number,
  searchHost?: string,
): NetGrant {
  const grant: NetGrant = {
    taskId,
    domains: [...new Set(domains.map((domain) => domain.toLowerCase()))],
    ...(searchHost ? { searchHost } : {}),
    authorizationVersion,
    state: 'ACTIVE',
    policyVersion: NET_POLICY_VERSION,
  };
  store.putRecord(NET_GRANT_KIND, taskId, grant);
  return grant;
}

export function revokeNetGrant(
  store: Store,
  taskId: string,
  authorizationVersion: number,
): NetGrant {
  const current = readNetGrant(store, taskId);
  if (!current) throw new HoraeError('NET_NOT_GRANTED', 'No network grant exists');
  const revoked: NetGrant = { ...current, state: 'REVOKED', authorizationVersion };
  store.putRecord(NET_GRANT_KIND, taskId, revoked);
  return revoked;
}

export function putNetFetch(store: Store, record: NetFetchRecord): NetFetchRecord {
  const parsed = NetFetchRecordSchema.parse(record);
  store.putRecord(NET_FETCH_KIND, parsed.id, parsed);
  return parsed;
}

export function listNetFetches(store: Store, taskId: string, limit: number): NetFetchRecord[] {
  return store
    .listTaskRecords<unknown>(NET_FETCH_KIND, taskId, limit)
    .map((value) => NetFetchRecordSchema.parse(value));
}
