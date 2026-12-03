import { NetOperationAuthority } from '../net-operations.js';
import { Engine } from '../engine.js';
import type { WebSearchAuthority } from '../web-search-state.js';
import { HoraeError } from '../../../contracts/src/index.js';

export interface NetworkRequestsPorts {
  network: Pick<NetOperationAuthority, 'prepare' | 'release' | 'settle' | 'inspect'>;
  search: Pick<WebSearchAuthority, 'profile' | 'configure' | 'lease'>;
  engine: Pick<Engine, 'userNetworkGet'>;
}

async function handleNetFetch(): Promise<unknown> {
  throw new HoraeError('NETWORK_EXECUTOR_REQUIRED', 'Use the control network executor');
}

export const NetworkRequests = {
  'control.userNetwork': async (ports: NetworkRequestsPorts, payload?: unknown) =>
    ports.engine.userNetworkGet(payload),
  'control.netFetch': handleNetFetch,
  'network.prepare': async (ports: NetworkRequestsPorts, payload?: unknown) =>
    ports.network.prepare(payload),
  'network.release': async (ports: NetworkRequestsPorts, payload?: unknown) =>
    ports.network.release(payload),
  'network.settle': async (ports: NetworkRequestsPorts, payload?: unknown) =>
    ports.network.settle(payload),
  'network.inspect': async (ports: NetworkRequestsPorts, payload?: unknown) =>
    ports.network.inspect(payload),
  'network.searchProfile': (ports: NetworkRequestsPorts) => ports.search.profile(),
  'network.configureSearch': (ports: NetworkRequestsPorts, payload?: unknown) =>
    ports.search.configure(payload),
  'network.searchLease': (ports: NetworkRequestsPorts, payload?: unknown) =>
    ports.search.lease(payload),
};
