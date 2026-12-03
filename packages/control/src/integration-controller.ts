import type {
  McpGrantChange,
  McpServerRevision,
  McpServerView,
  McpTaskGrant,
  SaveMcpServer,
} from '../../contracts/src/mcp-registry.js';
import type { VideoManifest, VideoUpload } from '../../contracts/src/video.js';
import { uploadVideo } from './video-upload.js';

export interface IntegrationController {
  mcpServers(): Promise<McpServerView[]>;
  mcpServer(serverId: string): Promise<McpServerView>;
  saveMcpServer(input: SaveMcpServer): Promise<McpServerView>;
  refreshMcpServer(input: McpServerRevision): Promise<McpServerView>;
  disableMcpServer(input: McpServerRevision): Promise<McpServerView>;
  mcpTaskGrants(taskId: string): Promise<McpTaskGrant[]>;
  changeMcpGrant(input: McpGrantChange): Promise<McpTaskGrant>;
  stageVideo(input: VideoUpload): Promise<VideoManifest>;
}

export function integrationController(port: {
  request<T>(method: string, input?: unknown): Promise<T>;
}): IntegrationController {
  return {
    mcpServers: () => port.request('desktop.mcpServers'),
    mcpServer: (serverId) => port.request('desktop.mcpServer', { serverId }),
    saveMcpServer: (input) => port.request('desktop.saveMcpServer', input),
    refreshMcpServer: (input) => port.request('desktop.refreshMcpServer', input),
    disableMcpServer: (input) => port.request('desktop.disableMcpServer', input),
    mcpTaskGrants: (taskId) => port.request('desktop.mcpTaskGrants', { taskId }),
    changeMcpGrant: (input) => port.request('desktop.changeMcpGrant', input),
    stageVideo: (input) => uploadVideo(port, input),
  };
}
