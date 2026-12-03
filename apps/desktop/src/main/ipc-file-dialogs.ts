import { app, dialog, shell, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import type { DesktopController, MainHandlers } from './ipc-types.js';
export function filesEndpointHandlers(
  window: BrowserWindow,
  controller: Pick<
    DesktopController,
    'importProjectSnapshot' | 'importKnowledgeCollection' | 'shutdown' | 'addUserWorkspaceRoot'
  >,
): MainHandlers<
  | 'openDataDirectory'
  | 'importNavigationProjectRoot'
  | 'importKnowledgeCollection'
  | 'pickHostExecRoot'
  | 'shutdownAndExit'
  | 'importProjectSnapshot'
  | 'addUserWorkspaceRoot'
> {
  return {
    openDataDirectory: async (call) => {
      {
        const target =
          call.args.target === 'dataDir'
            ? (process.env.HORAE_DATA_DIR ?? join(app.getPath('userData'), 'runtime'))
            : app.getPath('userData');
        const failure = await shell.openPath(target);
        if (failure) throw new Error(failure);
        return;
      }
    },
    importNavigationProjectRoot: async () => {
      {
        const selection = await dialog.showOpenDialog(window, {
          title: '添加项目源文件夹',
          buttonLabel: '添加',
          properties: ['openDirectory', 'dontAddToRecent'],
        });
        if (selection.canceled || selection.filePaths.length !== 1) return null;
        const path = selection.filePaths[0]!;
        const snapshot = await controller.importProjectSnapshot({ rootPath: path });
        return {
          id: randomUUID(),
          path,
          label: basename(path) || '源文件夹',
          snapshotId: snapshot.id,
        };
      }
    },
    importKnowledgeCollection: async () => {
      {
        const selection = await dialog.showOpenDialog(window, {
          title: '选择并导入本地资料库',
          buttonLabel: '导入只读资料',
          properties: ['openDirectory', 'dontAddToRecent'],
        });
        if (selection.canceled || selection.filePaths.length !== 1) return null;
        const rootPath = selection.filePaths[0]!;
        return await controller.importKnowledgeCollection({
          rootPath,
          label: basename(rootPath) || '本地资料库',
        });
      }
    },
    pickHostExecRoot: async () => {
      {
        const selection = await dialog.showOpenDialog(window, {
          title: '选择宿主执行目录',
          buttonLabel: '授权此目录',
          properties: ['openDirectory', 'dontAddToRecent'],
        });
        if (selection.canceled || selection.filePaths.length !== 1) return null;
        return selection.filePaths[0] ?? null;
      }
    },
    shutdownAndExit: async () => {
      await controller.shutdown();
      setTimeout(() => app.quit(), 0);
      return;
    },
    importProjectSnapshot: async () => {
      {
        const selection = await dialog.showOpenDialog(window, {
          title: '选择并导入只读项目快照',
          buttonLabel: '导入本地快照',
          properties: ['openDirectory', 'dontAddToRecent'],
        });
        if (selection.canceled || selection.filePaths.length !== 1) return null;
        return await controller.importProjectSnapshot({ rootPath: selection.filePaths[0]! });
      }
    },
    addUserWorkspaceRoot: async (call) => {
      {
        const selection = await dialog.showOpenDialog(window, {
          title: '选择要添加到工作区的目录',
          buttonLabel: '添加目录',
          properties: ['openDirectory', 'dontAddToRecent'],
        });
        if (selection.canceled || selection.filePaths.length !== 1) return null;
        return await controller.addUserWorkspaceRoot({
          ...call.args,
          path: selection.filePaths[0]!,
        });
      }
    },
  };
}
