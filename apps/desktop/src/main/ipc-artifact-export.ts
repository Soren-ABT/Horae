import { dialog, type BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import type { DesktopController, MainHandlers } from './ipc-types.js';
export function exportEndpointHandlers(
  window: BrowserWindow,
  controller: Pick<DesktopController, 'getArtifact' | 'recordArtifactExport'>,
): MainHandlers<'exportArtifact'> {
  return {
    exportArtifact: async (call) => {
      {
        const content = await controller.getArtifact(call.args.artifactHash);
        const selection = await dialog.showSaveDialog(window, {
          title: '导出产物',
          defaultPath: call.args.fileName,
          buttonLabel: '导出',
        });
        if (selection.canceled || !selection.filePath) return null;
        const bytes = Buffer.isBuffer(content)
          ? content
          : typeof content === 'string'
            ? Buffer.from(content, 'utf8')
            : Buffer.from(content.content, 'utf8');
        await writeFile(selection.filePath, bytes);
        await controller.recordArtifactExport({
          taskId: call.args.taskId,
          artifactHash: call.args.artifactHash,
          fileName: call.args.fileName,
          bytes: bytes.length,
        });
        return { path: selection.filePath };
      }
    },
  };
}
