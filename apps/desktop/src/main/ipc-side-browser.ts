import type { BrowserWorkspace } from './browser/browser-workspace.js';
import type { SideBrowserHost } from './browser/side-browser-host.js';
import type { MainHandlers } from './ipc-types.js';

export function sideBrowserHandlers(
  host: SideBrowserHost,
  workspace: BrowserWorkspace,
): MainHandlers<'sideBrowser' | 'browserWorkspace' | 'browserPage'> {
  return {
    sideBrowser: (call) => host.handle(call.args),
    browserWorkspace: (call) => workspace.manage(call.args),
    browserPage: (call) => workspace.page(call.args),
  };
}
