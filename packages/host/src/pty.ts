import { isAbsolute, join } from 'node:path';
import type { IPty } from 'node-pty';
import { HoraeError } from '../../contracts/src/index.js';
import { hostExecEnvironment } from '../../contracts/src/host-exec.js';
import type { TerminalSize } from '../../contracts/src/session-api.js';

function windowsShellArgs(showBanner: boolean) {
  // ConPTY transports UTF-8. Windows PowerShell 5.1 otherwise encodes console
  // writes with the system code page, which can replace names with '?'.
  const setup = [
    '[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [Console]::OutputEncoding',
  ];
  // -Command suppresses the default banner. Report the actual running engine.
  if (showBanner)
    setup.push("[Console]::WriteLine('Windows PowerShell ' + $PSVersionTable.PSVersion)");
  return ['-NoLogo', '-NoProfile', '-NoExit', '-Command', setup.join('; ')];
}

/** This interactive shell is owned by the local user controller. */
export async function launchPty(
  root: string,
  size: TerminalSize,
  options: { showBanner?: boolean; useConptyDll?: boolean } = {},
): Promise<IPty> {
  const windows = process.platform === 'win32';
  if (!windows && process.platform !== 'linux' && process.platform !== 'darwin')
    throw new HoraeError('PTY_UNAVAILABLE', 'This platform has no supported PTY backend.');
  const systemRoot = process.env.SystemRoot;
  if (windows && (!systemRoot || !isAbsolute(systemRoot)))
    throw new HoraeError('PTY_UNAVAILABLE', 'Windows PowerShell is unavailable.');
  const shell = windows
    ? join(systemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : '/bin/sh';
  const args = windows ? windowsShellArgs(options.showBanner ?? false) : ['-i'];
  const extra = { TERM: 'xterm-256color' };
  const env = hostExecEnvironment(process.env, extra);
  if (!windows) {
    for (const key of ['HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR'] as const) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    env.ENV = '';
  }
  try {
    const { spawn } = await import('node-pty');
    const terminal = spawn(shell, args, {
      cwd: root,
      name: extra.TERM,
      cols: size.columns,
      rows: size.rows,
      env,
      ...(windows
        ? { useConpty: true, useConptyDll: options.useConptyDll ?? false }
        : { encoding: null }),
    });
    if (windows && options.useConptyDll) {
      // node-pty 1.1.0 only drains this worker on kill. A shell that exits itself
      // also needs to release its named-pipe server after the final output.
      const { _agent } = terminal as IPty & {
        _agent: { _conoutSocketWorker: { dispose(): void } };
      };
      const exit = terminal.onExit(() => {
        exit.dispose();
        _agent._conoutSocketWorker.dispose();
      });
    }
    return terminal;
  } catch {
    throw new HoraeError('PTY_LAUNCH_FAILED', 'The native terminal process could not start.');
  }
}
