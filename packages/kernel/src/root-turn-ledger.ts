import type { Task } from '../../contracts/src/index.js';
import type { RootTurnContextHost } from './root-turn-context.js';

/** A single synchronous turn preparation reads each complete list at most
 * once. Keep the raw rows private to these readers. Only authorized projections
 * belong in a compiled context. Every new turn or independent recall starts
 * with new readers, including after a rollback, rebind or resume. */
export function rootTurnLedger(
  host: Pick<RootTurnContextHost, 'tools' | 'messages' | 'stages'>,
  task: Task,
) {
  let tools: ReturnType<typeof host.tools> | undefined;
  let messages: ReturnType<typeof host.messages> | undefined;
  let stages: ReturnType<typeof host.stages> | undefined;
  return {
    tools: () => (tools ??= host.tools(task.id)),
    messages: () => (messages ??= host.messages(task.id)),
    stages: () => (stages ??= host.stages(task)),
  };
}
