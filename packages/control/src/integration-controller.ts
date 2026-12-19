import type {
  McpGrantChange,
  McpServerRevision,
  McpServerView,
  McpTaskGrant,
  SaveMcpServer,
  McpAuthorizationView,
} from '../../contracts/src/mcp-registry.js';
import type { VideoManifest, VideoUpload } from '../../contracts/src/video.js';
import { uploadVideo } from './video-upload.js';
import type {
  PaperCardsQuery,
  PaperHeadersQuery,
  PaperCardHeader,
  PaperCard,
  PaperCheck,
  PaperSelection,
  SavePaper,
  PaperReceipt,
} from '../../contracts/src/paper-search.js';
import type { z } from 'zod';
import type { ContextSummary, GlobalMemoryCommand, GlobalMemoryView } from '../../contracts/src/global-memory.js';

export interface IntegrationController {
  globalMemory(command: GlobalMemoryCommand): Promise<GlobalMemoryView>;
  contextSummary(input: {taskId:string}): Promise<ContextSummary>;
  agentMd(command: import('../../contracts/src/agent-md.js').AgentMdCommand): Promise<import('../../contracts/src/agent-md.js').AgentMdSettings>;
  paperCards(input: z.input<typeof PaperCardsQuery>): Promise<PaperCard[]>;
  paperCardHeaders(input: z.input<typeof PaperHeadersQuery>): Promise<PaperCardHeader[]>;
  savePaper(input: SavePaper): Promise<PaperReceipt>;
  checkPaper(input: PaperSelection): Promise<PaperCheck>;
  attachPaperPdf(input: SavePaper & { path: string }): Promise<PaperReceipt>;
  authorizeMcpServer(input: McpServerRevision): Promise<McpAuthorizationView>;
  mcpAuthorization(serverId: string): Promise<McpAuthorizationView | null>;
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
    agentMd: (command) => port.request('desktop.agentMd',command),
    globalMemory: (command) => port.request('desktop.globalMemory',command),
    contextSummary: (input) => port.request('desktop.contextSummary',input),
    paperCards: (input) => port.request('desktop.paperCards', input),
    paperCardHeaders: (input) => port.request('desktop.paperCardHeaders', input),
    savePaper: (input) => port.request('desktop.savePaper', input),
    checkPaper: (input) => port.request('desktop.checkPaper', input),
    attachPaperPdf: (input) => port.request('desktop.attachPaperPdf', input),
    authorizeMcpServer: (input) => port.request('desktop.authorizeMcpServer', input),
    mcpAuthorization: (serverId) => port.request('desktop.mcpAuthorization', { serverId }),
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
