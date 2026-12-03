import { parseArgs } from 'node:util';
import { z } from 'zod';
import { sessionClient } from './session-client.js';

export async function runCompanionCli(args: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      origin: { type: 'string' },
      label: { type: 'string' },
      access: { type: 'string' },
    },
  });
  const [action, taskId, id, ...rest] = positionals;
  if (!taskId || rest.length)
    throw new Error('Use companion pair|list|revoke|revoke-pair|take-local <session-id>.');
  const api = sessionClient(values.server);
  if (action === 'pair' && !id) {
    const url = values.origin ? new URL('/attach', values.origin) : undefined;
    if (
      url &&
      (url.username ||
        url.password ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')))
    )
      throw new Error('Use the HTTPS companion origin or a loopback HTTP origin.');
    const result = await api.companion({
      action: 'pair',
      taskId,
      label: values.label,
      access: z.enum(['observe', 'control']).optional().parse(values.access),
    });
    if (!url) return result;
    url.hash = result.code;
    return { ticket: result.ticket, url: url.href };
  }
  if (action === 'list' && !id) return api.companion({ action: 'list', taskId });
  if (action === 'revoke' && id) return api.companion({ action: 'revoke', taskId, deviceId: id });
  if (action === 'revoke-pair' && id)
    return api.companion({ action: 'revoke_pair', taskId, ticketId: id });
  if (action === 'take-local' && !id) {
    const { lease } = await api.companion({ action: 'list', taskId });
    return api.companion({ action: 'take_local', taskId, expectedControlEpoch: lease.epoch });
  }
  throw new Error('Use companion pair|list|revoke|revoke-pair|take-local <session-id>.');
}
