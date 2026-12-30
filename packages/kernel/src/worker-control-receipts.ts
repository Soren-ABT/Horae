import type { Store } from '../../storage/src/index.js';
import { HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
export function controlIdentity(raw: unknown): { id: string; hash: string } {
  const input = raw as { id: unknown; hash: unknown };
  const id = IdentifierSchema.parse(input.id);
  if (typeof input.hash !== 'string' || !/^[a-f0-9]{64}$/.test(input.hash))
    throw new Error('INVALID_CONTROL_HASH');
  return { id: `desktop:${id}`, hash: input.hash };
}
export function controlReceipt(
  store: Pick<Store, 'getReceipt'>,
  raw: unknown,
): { found: false } | { found: true; result: unknown } {
  const identity = controlIdentity(raw);
  const receipt = store.getReceipt(identity.id);
  if (!receipt) return { found: false };
  if (receipt.hash !== identity.hash)
    throw new HoraeError('CONTROL_ID_CONFLICT', 'CONTROL_ID_CONFLICT');
  return { found: true, result: receipt.result };
}
