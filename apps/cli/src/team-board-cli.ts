import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { TeamCommandSchema } from '../../../packages/contracts/src/team.js';
import { WorkboardCommandSchema } from '../../../packages/contracts/src/workboard.js';
import { sessionClient } from './session-client.js';

const readCommand = async (path: string): Promise<unknown> =>
  JSON.parse(await readFile(path, 'utf8'));

export async function runBoardCli(args: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { server: { type: 'string' } },
  });
  const [action, cardId, hash, ...rest] = positionals;
  if (rest.length) throw new Error('Unexpected board arguments.');
  const api = sessionClient(values.server);
  if (action === 'list' && !hash)
    return api.workboard({ action, ...(cardId ? { taskId: cardId } : {}) });
  if ((action === 'get' || action === 'history') && cardId && !hash)
    return api.workboard({ action, cardId });
  if (action === 'source' && cardId && hash)
    return api.workboard({ action, cardId, deliveryHash: hash });
  if (action === 'apply' && cardId && !hash)
    return api.workboard(WorkboardCommandSchema.parse(await readCommand(cardId)));
  throw new Error('Use board list|get|history|source|apply.');
}

export async function runTeamCli(args: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      after: { type: 'string' },
      direction: { type: 'string' },
    },
  });
  const [action, taskId, planId, scopeId, ...rest] = positionals;
  if (rest.length) throw new Error('Unexpected team arguments.');
  const api = sessionClient(values.server);
  if (action === 'get' && taskId && !scopeId)
    return api.team({ action, input: { taskId, ...(planId ? { planId } : {}) } });
  if (action === 'inbox' && taskId && planId && scopeId)
    return api.team(
      TeamCommandSchema.parse({
        action,
        input: {
          taskId,
          planId,
          scopeId,
          direction: values.direction,
          afterSequence: values.after === undefined ? undefined : Number(values.after),
        },
      }),
    );
  if (action === 'apply' && taskId && !planId)
    return api.team(TeamCommandSchema.parse(await readCommand(taskId)));
  throw new Error('Use team get|inbox|apply.');
}
