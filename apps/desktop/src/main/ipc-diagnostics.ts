import { app, dialog, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HoraeError } from '../../../../packages/contracts/src/index.js';
import { TASK_DIAGNOSTICS_MAX_BYTES } from '../../../../packages/contracts/src/task-diagnostics.js';
import type { DesktopController, MainHandlers } from './ipc-types.js';

export function diagnosticsHandlers(
  window: BrowserWindow,
  controller: Pick<DesktopController, 'backendTasks'>,
): MainHandlers<'exportTaskDiagnostics'> {
  return {
    exportTaskDiagnostics: async (call) => {
      const { args } = call;
      const diagnostics = await controller.backendTasks.taskDiagnostics(args);
      const contents =
        JSON.stringify(
          {
            ...diagnostics,
            desktop: {
              version: app.getVersion(),
              electron: process.versions.electron,
              packaged: app.isPackaged,
            },
          },
          null,
          2,
        ) + '\n';
      if (Buffer.byteLength(contents) > TASK_DIAGNOSTICS_MAX_BYTES)
        throw new HoraeError('DIAGNOSTICS_TOO_LARGE', '请缩短诊断时间范围。');
      const selection = await dialog.showSaveDialog(window, {
        title: '导出任务诊断包',
        defaultPath: `horae-diagnostics-${args.taskId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64)}.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }],
        buttonLabel: '导出',
      });
      if (selection.canceled || !selection.filePath) return null;
      const temporary = join(dirname(selection.filePath), '.horae-diagnostics-' + randomUUID());
      try {
        await writeFile(temporary, contents, { encoding: 'utf8', flag: 'wx' });
        await rename(temporary, selection.filePath);
      } finally {
        await unlink(temporary).catch(() => {});
      }
      return { path: selection.filePath };
    },
  };
}
