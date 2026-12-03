import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { IdleTicketCommandSchema } from '../../../packages/contracts/src/idle-ticket.js';
import { sessionClient } from './session-client.js';

export async function runIdleCli(args: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      id: { type: 'string' },
      manual: { type: 'boolean', default: false },
      prompt: { type: 'string' },
      revision: { type: 'string' },
      'wait-ms': { type: 'string' },
      'ready-ms': { type: 'string' },
      'max-steps': { type: 'string' },
    },
  });
  const [action, id, ...rest] = positionals;
  if (rest.length) throw new Error('Provide one ticket or session ID.');
  const api = sessionClient(values.server);
  if (action === 'list')
    return api.idleTicket(IdleTicketCommandSchema.parse({ action, taskId: id }));
  if (action === 'request' && id) {
    const { fence } = await api.session(id);
    const count = (value?: string) => (value === undefined ? undefined : Number(value));
    return api.idleTicket(
      IdleTicketCommandSchema.parse({
        action,
        ticketId: values.id ?? randomUUID(),
        taskId: id,
        fence,
        autoStart: !values.manual,
        prompt: values.prompt,
        waitMs: count(values['wait-ms']),
        readyLeaseMs: count(values['ready-ms']),
        maxSteps: count(values['max-steps']),
      }),
    );
  }
  if (action === 'get' && id) return api.idleTicket({ action, ticketId: id });
  if ((action === 'consume' || action === 'cancel') && id) {
    const current = await api.idleTicket({ action: 'get', ticketId: id });
    if (action === 'consume' && current.state === 'CONSUMED' && values.revision === undefined)
      return current;
    return api.idleTicket(
      IdleTicketCommandSchema.parse({
        action,
        ticketId: id,
        expectedRevision:
          values.revision === undefined ? current.revision : Number(values.revision),
      }),
    );
  }
  throw new Error('Use idle request|list|get|consume|cancel.');
}
