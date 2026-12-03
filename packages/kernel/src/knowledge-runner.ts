import type { UserToolNextResult } from '../../contracts/src/user-task.js';
import { KernelClient, type TaskView } from './index.js';
import type { ProjectExecutionOptions } from './project-runner.js';
import { prepareReleasedTool, settleReleasedTool } from './released-tool.js';

/** Only a frozen actor-issued binding reaches the fixed, trusted read-only MCP service. */
export async function executeReleasedKnowledgeTool(
  client: KernelClient,
  dataDir: string,
  issued: UserToolNextResult,
  options: ProjectExecutionOptions & { signal?: AbortSignal } = {},
): Promise<TaskView> {
  const { request, descriptor } = issued;
  if (!issued.released || !request || !descriptor || !('knowledge' in descriptor))
    return issued.view;
  const work = await prepareReleasedTool(client, dataDir, issued, options);
  return settleReleasedTool(client, work, options);
}
