import { KernelClient } from '../../../kernel/src/index.js';
import {
  GetPermissionStateInputSchema,
  SetPermissionInputSchema,
  type PermissionStateView,
} from '../../../contracts/src/sandbox.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface PermissionsPorts {
  client: Pick<KernelClient, 'request'>;
  receipt: (identity: Identity) => Promise<Receipt>;
  changed: () => void;
}
async function handleGetPermissionState(ports: PermissionsPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userPermission', GetPermissionStateInputSchema.parse(raw));
}
async function handleSetPermission(
  ports: PermissionsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = SetPermissionInputSchema.parse(raw);
  let view: PermissionStateView;
  try {
    const result = await ports.client.request<Applied<PermissionStateView>>(
      'control.userSetPermission',
      { ...identity!, input },
    );
    view = result.result;
  } catch (error) {
    // A lost response is not proof the write failed: replay returns the
    // first result instead of applying the change twice.
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    view = prior.result as PermissionStateView;
  }
  ports.changed();
  return view;
}
export const PermissionsEndpoints = {
  'desktop.getPermissionState': handleGetPermissionState,
  'desktop.setPermission': handleSetPermission,
};
