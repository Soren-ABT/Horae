import type { MainHandlers } from './ipc-types.js';
import type { TerminalHost } from './terminal-host.js';

export function terminalHandlers(terminal: TerminalHost): MainHandlers<'terminalSession'> {
  return {
    terminalSession: (call) => terminal.handle(call.args),
  };
}
