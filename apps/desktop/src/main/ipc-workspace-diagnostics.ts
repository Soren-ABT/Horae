import type { DesktopController, MainHandlers } from './ipc-types.js';
import { readWorkspaceDiagnostics } from './workspace-language-service.js';

export function workspaceDiagnosticsHandlers(
  controller: DesktopController,
): MainHandlers<'getWorkspaceDiagnostics'> {
  return {
    getWorkspaceDiagnostics: (call) => readWorkspaceDiagnostics(controller, call.args),
  };
}
