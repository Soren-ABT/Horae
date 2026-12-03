import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { GatewayAdminCommandSchema } from '../../../packages/contracts/src/gateway.js';
import { sessionClient } from './session-client.js';

export async function runGatewayCli(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { server: { type: 'string' } },
  });
  const [action, target, ...rest] = positionals;
  if (rest.length) throw new Error('Use gateway list|get|receipts|apply.');
  const api = sessionClient(values.server);
  if (action === 'list' && !target) return api.gateway({ action });
  if ((action === 'get' || action === 'receipts') && target)
    return api.gateway({ action, routeId: target });
  if (action === 'apply' && target) {
    const raw: unknown = JSON.parse(await readFile(target, 'utf8'));
    return api.gateway(GatewayAdminCommandSchema.parse(raw));
  }
  throw new Error('Use gateway list|get|receipts|apply.');
}
