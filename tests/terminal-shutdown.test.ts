import { expect, test, vi } from 'vitest';
import { TerminalHost } from '../apps/desktop/src/main/terminal-host.js';

const launch = vi.hoisted(() => vi.fn());
vi.mock('../packages/host/src/pty.js', () => ({ launchPty: launch }));

function shell() {
  let exit!: (event: { exitCode: number }) => void;
  return {
    kill: vi.fn(),
    onData: () => ({ dispose() {} }),
    onExit(callback: typeof exit) {
      exit = callback;
      return { dispose() {} };
    },
    finish: () => exit({ exitCode: 0 }),
  };
}

function windowHost() {
  return new TerminalHost({
    onChange: () => () => {},
    readDesktop: async ({ taskId }) => ({
      selectedConversation: { taskId, projectId: null },
      navigation: { projects: [] },
    }),
    getUserHostExec: async ({ taskId }) => ({
      taskId,
      grant: null,
      policyVersion: 'host-exec-v1',
      records: [],
    }),
  });
}

test('window shutdown waits for exit and avoids overlapping Windows console teardown', async () => {
  const a = windowHost();
  const b = windowHost();
  const first = shell();
  const second = shell();
  const third = shell();
  launch.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
  await a.handle({ taskId: 'a', action: 'OPEN' });
  await b.handle({ taskId: 'b', action: 'OPEN' });
  await b.handle({ taskId: 'c', action: 'OPEN' });
  const done = vi.fn();
  const closing = Promise.all([a.close(), b.close(), b.close()]).then(done);
  await vi.waitFor(() => expect(first.kill).toHaveBeenCalledTimes(1));
  const immediate = process.platform === 'win32' ? 0 : 1;
  expect(second.kill).toHaveBeenCalledTimes(immediate);
  expect(third.kill).toHaveBeenCalledTimes(immediate);
  // This shell exits naturally while another console is still closing.
  third.finish();
  first.finish();
  await vi.waitFor(() => expect(second.kill).toHaveBeenCalledTimes(1));
  expect(done).not.toHaveBeenCalled();
  second.finish();
  await closing;
  expect(done).toHaveBeenCalledTimes(1);
  expect(third.kill).toHaveBeenCalledTimes(immediate);
});
