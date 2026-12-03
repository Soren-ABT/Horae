import type { UserToolNextResult } from '../../contracts/src/user-task.js';
import type { KernelClient, TaskView } from './index.js';
import { executeReleasedBrowserTool, type BrowserExecutionPort } from './browser-runner.js';
import { executeReleasedMcpTool, type McpToolExecutionPort } from './mcp-tool-runner.js';
import { executeReleasedWebSearch, type WebSearchExecutionPort } from './web-search-runner.js';
import {
  prepareReleasedTool,
  settleReleasedTool,
  type ReleasedToolOptions,
} from './released-tool.js';

export type { ProjectExecutionPhase } from './released-tool.js';
export interface ProjectExecutionOptions extends ReleasedToolOptions {
  /** Desktop-page executor; absent in headless runs, where browser calls settle as errors. */
  browser?: BrowserExecutionPort;
  webSearch?: WebSearchExecutionPort;
  mcp?: McpToolExecutionPort;
}

/**
 * One actor release. Workspace edits create immutable candidates; only the actor commits a head.
 *
 * The work and the settlement are separate calls so a batch can overlap the
 * first and keep the second in recorded order (see released-tool.ts).
 */
export async function executeReleasedProjectTool(
  client: KernelClient,
  dataDir: string,
  issued: UserToolNextResult,
  options: ProjectExecutionOptions = {},
): Promise<TaskView> {
  const { descriptor, request } = issued;
  if (!issued.released || !descriptor || !request) return issued.view;
  if ('browser' in descriptor) return executeReleasedBrowserTool(client, issued, options);
  if ('mcp' in descriptor) return executeReleasedMcpTool(client, issued, descriptor, options);
  if ('webSearch' in descriptor)
    return executeReleasedWebSearch(client, issued, descriptor, options);
  if ('knowledge' in descriptor) throw new Error('KNOWLEDGE_EXECUTOR_REQUIRED');
  const work = await prepareReleasedTool(client, dataDir, issued, options);
  return settleReleasedTool(client, work, options);
}
