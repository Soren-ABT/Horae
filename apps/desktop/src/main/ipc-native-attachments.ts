import { dialog, type BrowserWindow } from 'electron';
import type { DesktopController, MainHandlers, MainReply } from './ipc-types.js';
const attachmentRequests = new Map<string, Promise<MainReply<'prepareAttachments'>>>();
export function attachmentsHandlers(
  window: BrowserWindow,
  controller: Pick<DesktopController, 'getAttachmentPreparation' | 'prepareAttachments'>,
): MainHandlers<'prepareAttachments'> {
  return {
    prepareAttachments: async (call) => {
      {
        const existing = attachmentRequests.get(call.args.requestId);
        if (existing) {
          return await existing;
        }
        const bridge = controller,
          owner = window;
        const pending = (async () => {
          const prior = await bridge.getAttachmentPreparation(call.args);
          if (prior) return prior;
          const selection = await dialog.showOpenDialog(owner, {
            title: '添加文件',
            buttonLabel: '添加',
            properties: ['openFile', 'multiSelections', 'dontAddToRecent'],
            filters: [
              {
                name: 'PDF 与 UTF-8 文本、代码和数据',
                extensions: [
                  'pdf',
                  'txt',
                  'md',
                  'csv',
                  'json',
                  'jsonl',
                  'py',
                  'js',
                  'ts',
                  'tsx',
                  'jsx',
                  'rs',
                  'go',
                  'c',
                  'cpp',
                  'h',
                  'hpp',
                  'java',
                  'css',
                  'html',
                  'xml',
                  'yaml',
                  'yml',
                  'toml',
                  'sql',
                  'tex',
                  'log',
                ],
              },
              { name: '所有文件（不支持的格式将明确列出）', extensions: ['*'] },
            ],
          });
          if (selection.canceled || selection.filePaths.length === 0) return null;
          if (selection.filePaths.length > 16) throw new Error('一次最多添加 16 个文件。');
          return bridge.prepareAttachments({
            requestId: call.args.requestId,
            filePaths: selection.filePaths,
          });
        })();
        attachmentRequests.set(call.args.requestId, pending);
        try {
          return await pending;
        } finally {
          if (attachmentRequests.get(call.args.requestId) === pending)
            attachmentRequests.delete(call.args.requestId);
        }
      }
    },
  };
}
