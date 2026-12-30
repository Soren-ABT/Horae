import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, vi } from 'vitest';
import { TerminalHost } from '../apps/desktop/src/main/terminal-host.js';
import type { UserHostExecView } from '../packages/contracts/src/host-exec-grant.js';
import type { NavigationRoot } from '../packages/contracts/src/navigation.js';

const unfiled = async ({ taskId }: { taskId: string }) => ({
  selectedConversation: { taskId, projectId: null },
  navigation: { projects: [] },
});
const ungranted = async ({ taskId }: { taskId: string }): Promise<UserHostExecView> => ({
  taskId,
  grant: null,
  policyVersion: 'host-exec-v1',
  records: [],
});
const noChanges = () => () => {};

test.skipIf(process.platform !== 'win32')(
  'opens a real interactive shell in the primary folder and resumes the same session',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'horae-terminal-主目录-'));
    const taskId = 'terminal-task';
    const roots: NavigationRoot[] = [
      { id: 'other', path: tmpdir(), label: 'Other' },
      { id: 'main', path: root, label: 'Main' },
    ];
    let primary = 'main';
    let notify = () => {};
    const getUserHostExec = vi.fn(ungranted);
    const host = new TerminalHost({
      readDesktop: async () => ({
        selectedConversation: { taskId, projectId: 'project' },
        navigation: {
          projects: [{ id: 'project', primaryRootId: primary, roots, deletedAt: null }],
        },
      }),
      getUserHostExec,
      onChange: (callback) => {
        notify = callback;
        return () => {};
      },
    });
    try {
      const [first, duplicate] = await Promise.all([
        host.handle({ action: 'OPEN', taskId }),
        host.handle({ action: 'OPEN', taskId }),
      ]);
      expect(first?.sessionId).toBe(duplicate?.sessionId);
      const sessionId = first!.sessionId;
      const send = (text: string) => host.handle({ action: 'INPUT', taskId, sessionId, text });
      let offset = 0;
      let all = '';
      const waitFor = async (pattern: RegExp) => {
        await vi.waitFor(
          async () => {
            const next = await host.handle({ action: 'READ', taskId, after: offset, waitMs: 100 });
            expect(next?.outputStart).toBe(offset);
            offset = next!.outputEnd;
            all += next!.output;
            expect(stripVTControlCharacters(all)).toMatch(pattern);
          },
          { timeout: 12_000, interval: 30 },
        );
      };
      await waitFor(/PS [^\n]+> /u);
      expect(stripVTControlCharacters(all)).toContain('Windows PowerShell');
      expect(stripVTControlCharacters(all)).toContain('PS ' + root + '> ');
      await host.handle({ action: 'RESIZE', taskId, sessionId, cols: 150, rows: 32 });
      await send(
        "[Console]::WriteLine('编码'+'='+[Console]::InputEncoding.CodePage+','+[Console]::OutputEncoding.CodePage+','+$OutputEncoding.CodePage)\r",
      );
      await waitFor(/编码=65001,65001,65001/u);
      await send('$v = 42\r');
      expect((await host.handle({ action: 'OPEN', taskId }))?.sessionId).toBe(sessionId);
      await send(
        "[Console]::WriteLine(('实际路径' + '=' + $pwd.Path)); [Console]::WriteLine(('状态' + '=' + $v + ',' + [Console]::WindowWidth + ',' + $PID))\r",
      );
      await waitFor(/状态=42,150,\d+/u);
      const trace = stripVTControlCharacters(all);
      expect(trace).toContain('实际路径=' + root);
      const pid = Number(/状态=42,150,(\d+)/u.exec(trace)![1]);
      const node = process.execPath.replaceAll("'", "''");
      await send(
        `& '${node}' -e "console.log('child' + '=' + process.pid);setTimeout(()=>{},60000)"\r`,
      );
      await waitFor(/child=\d+/);
      const child = Number(/child=(\d+)/.exec(stripVTControlCharacters(all))![1]);
      primary = 'other';
      notify();
      expect(await host.handle({ action: 'READ', taskId })).toBeNull();
      await expect(send('Get-Location\r')).rejects.toMatchObject({ code: 'TERMINAL_NOT_FOUND' });
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      expect(() => process.kill(child, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      expect((await host.handle({ action: 'OPEN', taskId }))?.rootPath).toBe(tmpdir());
      expect(getUserHostExec).not.toHaveBeenCalled();
    } finally {
      await host.close();
      if (
        dirname(resolve(root)) !== resolve(tmpdir()) ||
        !basename(root).startsWith('horae-terminal-主目录-')
      )
        throw new Error('UNSAFE_TEST_CLEANUP');
      rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  },
  30_000,
);

test('rejects a remote primary folder and uses the launch directory when a local one is missing', async () => {
  const taskId = 'scope-task';
  const root: NavigationRoot = {
    id: 'primary',
    label: 'Remote',
    path: tmpdir(),
    remoteLocation: { id: 'server', revision: 1 },
  };
  const host = new TerminalHost(
    {
      readDesktop: async () => ({
        selectedConversation: { taskId, projectId: 'project' },
        navigation: {
          projects: [{ id: 'project', primaryRootId: 'primary', roots: [root], deletedAt: null }],
        },
      }),
      getUserHostExec: ungranted,
      onChange: noChanges,
    },
    tmpdir(),
  );
  try {
    await expect(host.handle({ action: 'OPEN', taskId })).rejects.toMatchObject({
      code: 'TERMINAL_REMOTE_ROOT',
    });
    delete root.remoteLocation;
    root.path = join(tmpdir(), 'missing-horae-primary-' + crypto.randomUUID());
    await expect(host.handle({ action: 'OPEN', taskId })).resolves.toMatchObject({
      state: 'RUNNING',
      rootPath: tmpdir(),
      unavailablePrimaryRoot: root.path,
    });
  } finally {
    await host.close();
  }
});

test('rejects a grant response owned by a different task', async () => {
  const host = new TerminalHost({
    readDesktop: unfiled,
    getUserHostExec: async () => ungranted({ taskId: 'other' }),
    onChange: noChanges,
  });
  try {
    await expect(host.handle({ action: 'OPEN', taskId: 'own-task' })).rejects.toMatchObject({
      code: 'TERMINAL_TASK_NOT_FOUND',
    });
  } finally {
    await host.close();
  }
});

test('rechecks an opening scope if the grant changes during lookup', async () => {
  const taskId = 'opening-grant';
  const arrived = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let authorized = true,
    notify = () => {},
    checks = 0;
  const host = new TerminalHost({
    readDesktop: unfiled,
    getUserHostExec: async () => {
      const info = await ungranted({ taskId });
      if (authorized)
        info.grant = {
          taskId,
          rootPath: tmpdir(),
          authorizationVersion: 1,
          state: 'ACTIVE',
          policyVersion: 'host-exec-v1',
        };
      if (++checks === 1) {
        arrived.resolve();
        await resume.promise;
      }
      return info;
    },
    onChange: (callback) => {
      notify = callback;
      return () => {};
    },
  });
  try {
    const opening = host.handle({ action: 'OPEN', taskId });
    await arrived.promise;
    authorized = false;
    notify();
    resume.resolve();
    expect((await opening)?.rootPath).toBe(homedir());
    expect(checks).toBeGreaterThan(1);
  } finally {
    resume.resolve();
    await host.close();
  }
});

test('waits for the previous shell before opening its replacement', async () => {
  const host = new TerminalHost({
    readDesktop: unfiled,
    getUserHostExec: ungranted,
    onChange: noChanges,
  });
  const taskId = 'reopen-terminal';
  try {
    const first = (await host.handle({ action: 'OPEN', taskId }))!;
    let finished = false;
    const closing = host
      .handle({ action: 'CLOSE', taskId, sessionId: first.sessionId })
      .then(() => {
        finished = true;
      });
    const replacement = await host.handle({ action: 'OPEN', taskId });
    await closing;
    expect(finished).toBe(true);
    expect(replacement?.sessionId).not.toBe(first.sessionId);
  } finally {
    await host.close();
  }
});

test('counts starting and retiring shells in the window limit and joins duplicate closes', async () => {
  const host = new TerminalHost({
    readDesktop: unfiled,
    getUserHostExec: ungranted,
    onChange: noChanges,
  });
  try {
    const tasks = ['term-a', 'term-b', 'term-c', 'term-d'];
    const all = await Promise.all(tasks.map((taskId) => host.handle({ action: 'OPEN', taskId })));
    await expect(host.handle({ action: 'OPEN', taskId: 'term-e' })).rejects.toMatchObject({
      code: 'TERMINAL_LIMIT',
    });
    const close = { action: 'CLOSE' as const, taskId: tasks[0]!, sessionId: all[0]!.sessionId };
    let joined = false;
    const closing = Promise.all([host.handle(close), host.handle(close)]).then(() => {
      joined = true;
    });
    try {
      expect(await host.handle({ action: 'OPEN', taskId: 'term-e' })).toMatchObject({
        taskId: 'term-e',
        state: 'RUNNING',
      });
      expect(joined).toBe(true);
    } finally {
      await closing;
    }
  } finally {
    await host.close();
  }
});

test.skipIf(process.platform !== 'win32')(
  'releases the ConPTY output worker after the shell exits itself',
  async () => {
    const ports = () =>
      process.getActiveResourcesInfo().filter((kind) => kind === 'MessagePort').length;
    const before = ports();
    const taskId = 'terminal-natural-exit';
    const host = new TerminalHost({
      readDesktop: unfiled,
      getUserHostExec: ungranted,
      onChange: noChanges,
    });
    try {
      const session = (await host.handle({ action: 'OPEN', taskId }))!;
      await host.handle({
        action: 'INPUT',
        taskId,
        sessionId: session.sessionId,
        text: 'exit 7\r',
      });
      await vi.waitFor(
        async () => {
          expect(await host.handle({ action: 'READ', taskId })).toMatchObject({
            state: 'EXITED',
            exitCode: 7,
          });
        },
        { timeout: 8_000, interval: 50 },
      );
    } finally {
      await host.close();
    }
    await vi.waitFor(() => expect(ports()).toBeLessThanOrEqual(before), {
      timeout: 5_000,
      interval: 100,
    });
  },
);

test('retires the fallback grant shell after revocation in an unfiled chat', async () => {
  const taskId = 'unfiled-fallback';
  const view = await ungranted({ taskId });
  view.grant = {
    taskId,
    rootPath: tmpdir(),
    authorizationVersion: 1,
    state: 'ACTIVE',
    policyVersion: 'host-exec-v1',
  };
  const host = new TerminalHost({
    readDesktop: unfiled,
    getUserHostExec: async () => view,
    onChange: noChanges,
  });
  try {
    const session = (await host.handle({ action: 'OPEN', taskId }))!;
    expect(session.rootPath).toBe(tmpdir());
    view.grant = null;
    expect(await host.handle({ action: 'READ', taskId })).toBeNull();
    await expect(
      host.handle({ action: 'INPUT', taskId, sessionId: session.sessionId, text: '\r' }),
    ).rejects.toMatchObject({ code: 'TERMINAL_NOT_FOUND' });
    expect((await host.handle({ action: 'OPEN', taskId }))?.rootPath).toBe(homedir());
  } finally {
    await host.close();
  }
});
