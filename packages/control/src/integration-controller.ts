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
import {
  ActivateSkillInputSchema,
  DeactivateSkillInputSchema,
  SkillCatalogQuerySchema,
  SkillProfileViewSchema,
  type ActivateSkillInput,
  type DeactivateSkillInput,
  type SkillCatalogQuery,
  type SkillCatalogView,
} from '../../contracts/src/desktop-skills.js';
import type { ActiveSkillRecord, SkillCard } from '../../contracts/src/skills.js';
import { checkedSkillCatalog, checkedSkillChange } from './desktop-skills.js';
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
import type {
  ContextSummary,
  GlobalMemoryCommand,
  GlobalMemoryView,
} from '../../contracts/src/global-memory.js';

export interface IntegrationController {
  skillProfile(): Promise<SkillCard[]>;
  skillCatalog(query: SkillCatalogQuery): Promise<SkillCatalogView>;
  activateSkill(input: ActivateSkillInput): Promise<ActiveSkillRecord>;
  deactivateSkill(input: DeactivateSkillInput): Promise<ActiveSkillRecord>;
  globalMemory(command: GlobalMemoryCommand): Promise<GlobalMemoryView>;
  contextSummary(input: { taskId: string }): Promise<ContextSummary>;
  agentMd(
    command: import('../../contracts/src/agent-md.js').AgentMdCommand,
  ): Promise<import('../../contracts/src/agent-md.js').AgentMdSettings>;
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
    skillProfile: async () =>
      SkillProfileViewSchema.parse(
        await port.request('desktop.manageSkills', { action: 'profile' }),
      ),
    skillCatalog: async (query) => {
      const scope = SkillCatalogQuerySchema.parse(query);
      const reply = await port.request('desktop.manageSkills', { ...scope, action: 'catalog' });
      return checkedSkillCatalog(scope, reply);
    },
    activateSkill: async (input) => {
      const selection = ActivateSkillInputSchema.parse(input);
      const reply = await port.request('desktop.manageSkills', {
        ...selection,
        action: 'activate',
      });
      return checkedSkillChange(selection, reply);
    },
    deactivateSkill: async (input) => {
      const selection = DeactivateSkillInputSchema.parse(input);
      const reply = await port.request('desktop.manageSkills', {
        ...selection,
        action: 'deactivate',
      });
      return checkedSkillChange(selection, reply);
    },
    agentMd: (command) => port.request('desktop.agentMd', command),
    globalMemory: (command) => port.request('desktop.globalMemory', command),
    contextSummary: (input) => port.request('desktop.contextSummary', input),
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
