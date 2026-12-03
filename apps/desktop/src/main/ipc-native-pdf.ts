import { dialog, type BrowserWindow } from 'electron';
import { basename } from 'node:path';
import type { DesktopController, MainHandlers, MainReply } from './ipc-types.js';
const pdfImportRequests = new Map<string, Promise<MainReply<'importKnowledgePdfs'>>>();
export function pdfHandlers(
  window: BrowserWindow,
  controller: Pick<DesktopController, 'getKnowledgePdfImport' | 'importKnowledgePdfs'>,
): MainHandlers<'importKnowledgePdfs'> {
  return {
    importKnowledgePdfs: async (call) => {
      {
        const existing = pdfImportRequests.get(call.args.requestId);
        if (existing) {
          return await existing;
        }
        const bridge = controller,
          owner = window;
        const pending = (async () => {
          const prior = await bridge.getKnowledgePdfImport(call.args);
          if (prior) return prior;
          const selection = await dialog.showOpenDialog(owner, {
            title: '选择 PDF 资料',
            buttonLabel: '导入 PDF',
            properties: ['openFile', 'multiSelections', 'dontAddToRecent'],
            filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
          });
          if (selection.canceled || selection.filePaths.length === 0) return null;
          if (selection.filePaths.length > 16) throw new Error('一次最多选择 16 份 PDF。');
          return bridge.importKnowledgePdfs({
            requestId: call.args.requestId,
            filePaths: selection.filePaths,
            label:
              selection.filePaths.length === 1
                ? basename(selection.filePaths[0]!)
                : `PDF 资料 · ${selection.filePaths.length} 份`,
          });
        })();
        pdfImportRequests.set(call.args.requestId, pending);
        try {
          return await pending;
        } finally {
          if (pdfImportRequests.get(call.args.requestId) === pending)
            pdfImportRequests.delete(call.args.requestId);
        }
      }
    },
  };
}
