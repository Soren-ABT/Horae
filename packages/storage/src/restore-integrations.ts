import type {
  CompanionDevice,
  CompanionLease,
  CompanionTicket,
} from '../../contracts/src/companion.js';
import type { GatewayRoute } from '../../contracts/src/gateway.js';
import type { LocationRecord } from '../../contracts/src/execution-location.js';
import type { Store } from './store.js';

/** A restored profile needs fresh authorization for external access and delivery. */
export function fenceRestoredIntegrations(store: Pick<Store, 'listRecords' | 'putRecord'>): void {
  const now = Date.now();
  for (const ticket of store.listRecords<CompanionTicket>('companion-ticket'))
    if (ticket.state === 'OPEN')
      store.putRecord('companion-ticket', ticket.id, { ...ticket, state: 'REVOKED' });
  for (const device of store.listRecords<CompanionDevice>('companion-device'))
    if (device.revokedAt === null)
      store.putRecord('companion-device', device.id, { ...device, revokedAt: now });
  for (const lease of store.listRecords<CompanionLease>('companion-lease'))
    if (lease.deviceId)
      store.putRecord('companion-lease', lease.taskId, {
        ...lease,
        deviceId: null,
        epoch: lease.epoch + 1,
        changedAt: now,
      });
  for (const route of store.listRecords<GatewayRoute>('gateway-route'))
    if (route.active)
      store.putRecord('gateway-route', route.id, {
        ...route,
        active: false,
        revision: route.revision + 1,
        updatedAt: now,
      });
  for (const location of store.listRecords<LocationRecord>('execution-location'))
    if (location.active)
      store.putRecord('execution-location', location.id, {
        ...location,
        active: false,
        updatedAt: now,
      });
}
