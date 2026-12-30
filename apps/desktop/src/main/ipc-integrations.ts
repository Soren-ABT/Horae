import { dialog, shell, type BrowserWindow } from 'electron';
import type { DesktopController, MainHandlers } from './ipc-types.js';

export function integrationHandlers(
  window: BrowserWindow,
  { integrations }: Pick<DesktopController, 'integrations'>,
): MainHandlers<
  | 'skillProfile'
  | 'skillCatalog'
  | 'activateSkill'
  | 'deactivateSkill'
  | 'paperCards'
  | 'checkPaper'
  | 'paperCardHeaders'
  | 'savePaper'
  | 'attachPaperPdf'
  | 'mcpServers'
  | 'agentMd'
  | 'globalMemory'
  | 'contextSummary'
  | 'saveMcpServer'
  | 'disableMcpServer'
  | 'refreshMcpServer'
  | 'authorizeMcpServer'
  | 'mcpAuthorization'
  | 'mcpTaskGrants'
  | 'changeMcpGrant'
> {
  return {
    skillProfile: () => integrations.skillProfile(),
    skillCatalog: (call) => integrations.skillCatalog(call.args),
    activateSkill: (call) => integrations.activateSkill(call.args),
    deactivateSkill: (call) => integrations.deactivateSkill(call.args),
    agentMd: (call) => integrations.agentMd(call.args),
    globalMemory: (call) => integrations.globalMemory(call.args),
    contextSummary: (call) => integrations.contextSummary(call.args),
    paperCards: (call) => integrations.paperCards(call.args),
    checkPaper: (call) => integrations.checkPaper(call.args),
    paperCardHeaders: (call) => integrations.paperCardHeaders(call.args),
    savePaper: (call) => integrations.savePaper(call.args),
    attachPaperPdf: async (call) => {
      const chosen = await dialog.showOpenDialog(window, {
        title: '为这篇论文补充 PDF',
        buttonLabel: '收录 PDF',
        properties: ['openFile', 'dontAddToRecent'],
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
      });
      if (chosen.canceled || !chosen.filePaths[0]) return null;
      return integrations.attachPaperPdf({ ...call.args, path: chosen.filePaths[0] });
    },
    mcpServers: () => integrations.mcpServers(),
    saveMcpServer: (call) => integrations.saveMcpServer(call.args),
    disableMcpServer: (call) => integrations.disableMcpServer(call.args),
    refreshMcpServer: (call) => integrations.refreshMcpServer(call.args),
    authorizeMcpServer: async (call) => {
      const attempt = await integrations.authorizeMcpServer(call.args);
      if (attempt.authorizationUrl) {
        const url = new URL(attempt.authorizationUrl);
        if (url.protocol !== 'https:' || url.username || url.password)
          throw new Error('无效的授权地址。');
        await shell.openExternal(url.href);
      }
      return attempt;
    },
    mcpAuthorization: (call) => integrations.mcpAuthorization(call.args.serverId),
    mcpTaskGrants: (call) => integrations.mcpTaskGrants(call.args.taskId),
    changeMcpGrant: (call) => integrations.changeMcpGrant(call.args),
  };
}
