import { SessionExecutionCommandSchema } from '../../contracts/src/user-execution.js';
import type { SessionControl } from './session-commands.js';

const commands = {
  workspace: 'desktop.enableUserWorkspace',
  enable: 'desktop.enableUserExecution',
  revoke: 'desktop.revokeUserExecution',
  cancel: 'desktop.cancelUserExecution',
  reconcile: 'desktop.reconcileUserExecution',
} as const;

export async function sessionExecution(control: SessionControl, taskId: string, raw: unknown) {
  const { action, ...fields } = SessionExecutionCommandSchema.parse(raw);
  if (action === 'list') return control.request('desktop.userExecutions', { taskId, ...fields });
  if (action === 'log') return control.request('desktop.executionLog', { taskId, ...fields });
  const { requestId, ...input } = fields as typeof fields & { requestId: string };
  await control.request(commands[action], { taskId, ...input }, requestId);
  return control.request('desktop.userExecutions', { taskId });
}
