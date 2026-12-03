import { type BrowserWindow } from 'electron';
import { exportEndpointHandlers } from './ipc-artifact-export.js';
import { filesEndpointHandlers } from './ipc-file-dialogs.js';
import type { DesktopController } from './ipc-types.js';
export function filesHandlers(
  window: BrowserWindow,
  controller: Pick<
    DesktopController,
    | 'importProjectSnapshot'
    | 'importKnowledgeCollection'
    | 'getArtifact'
    | 'recordArtifactExport'
    | 'shutdown'
    | 'addUserWorkspaceRoot'
  >,
) {
  return {
    ...exportEndpointHandlers(window, controller),
    ...filesEndpointHandlers(window, controller),
  };
}
