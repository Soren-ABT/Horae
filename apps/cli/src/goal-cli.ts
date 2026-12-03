import { parseArgs } from 'node:util';
import { sessionClient } from './session-client.js';

function number(value: string | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('Provide a non-negative integer for ' + label);
  return Number(value);
}

export async function runGoalCli(args: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      revision: { type: 'string' },
      'token-budget': { type: 'string' },
      'max-continuations': { type: 'string' },
      'max-steps': { type: 'string' },
    },
  });
  const [action, taskId, ...words] = positionals;
  const api = sessionClient(values.server);
  if (action === 'list' && !taskId) return api.goal({ action });
  if (!taskId) throw new Error('Provide a session ID.');
  if (action === 'get' && !words.length) return api.goal({ action, taskId });
  const current = await api.goal({ action: 'get', taskId });
  const expectedRevision = number(values.revision, '--revision') ?? current?.revision ?? null;
  const text = words.join(' ').trim();
  if (action === 'set' && text) {
    const rawBudget = values['token-budget'];
    const tokenBudget = rawBudget === 'none' ? null : number(rawBudget, '--token-budget');
    const continuationLimit = number(values['max-continuations'], '--max-continuations');
    const maxSteps = number(values['max-steps'], '--max-steps');
    return api.goal({
      action,
      taskId,
      expectedRevision,
      objective: text,
      ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      ...(continuationLimit !== undefined ? { continuationLimit } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
    });
  }
  if (expectedRevision !== null) {
    if ((action === 'pause' || action === 'resume') && !text)
      return api.goal({ action, taskId, expectedRevision });
    if ((action === 'block' || action === 'complete') && text)
      return api.goal({ action, taskId, expectedRevision, reason: text });
  }
  throw new Error('Use goal set|get|pause|resume|block|complete for an existing session.');
}
