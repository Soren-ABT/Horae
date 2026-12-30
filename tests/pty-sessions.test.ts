import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { expect, test, vi } from 'vitest';
import { PtyOutput } from '../packages/control/src/pty-output.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { SessionTranscript, TerminalRef } from '../packages/contracts/src/session-api.js';
import { openSessionServer } from '../dist/packages/control/src/session-server.js';
import { PipeDaemonClient } from '../dist/packages/control/src/pipe-client.js';
import { HoraeClient } from '../packages/sdk/src/index.js';
import { seedResourcePool } from './helpers/desktop-resources.js';

const exec = promisify(execFile);

test('replays byte ranges exactly across output eviction, ring wrapping and multibyte text', () => {
  const output = new PtyOutput();
  const first = Buffer.alloc(250_000, 0x61);
  const second = Buffer.concat([
    Buffer.from('中文'),
    Buffer.alloc(25_000, 0x62),
    Buffer.from('終'),
  ]);
  output.append(first);
  output.append(second);
  const expected = Buffer.concat([first, second]).subarray(-(256 * 1024));
  const chunks: Buffer[] = [];
  let cursor = 0;
  while (cursor < output.end) {
    const page = output.page(cursor);
    expect(page.truncated).toBe(cursor === 0);
    expect(page.to - page.from).toBeLessThanOrEqual(32 * 1024);
    chunks.push(Buffer.from(page.dataBase64, 'base64'));
    cursor = page.to;
  }
  expect(Buffer.concat(chunks)).toEqual(expected);
  expect(output.page(output.end)).toEqual({
    from: output.end,
    to: output.end,
    truncated: false,
    dataBase64: '',
  });
});

function waitForOutput(client: HoraeClient, ref: TerminalRef, from: number, pattern: RegExp) {
  let after = from;
  let content = '';
  const decoder = new TextDecoder();
  return vi.waitFor(
    async () => {
      const page = await client.readTerminal(ref, after);
      content += decoder.decode(Buffer.from(page.dataBase64, 'base64'), { stream: true });
      after = page.to;
      const match = pattern.exec(stripVTControlCharacters(content));
      expect(
        match,
        `waiting for ${pattern} after byte ${from}, received through ${after}: ${JSON.stringify(content.slice(-2000))}`,
      ).not.toBeNull();
      return { after, match: match! };
    },
    { timeout: 12_000, interval: 100 },
  );
}

test.skipIf(process.platform !== 'win32')(
  'reattaches the same ConPTY, transfers input ownership, resizes, and observes revocation',
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'horae-conpty-'));
    const dataDir = join(temp, 'runtime');
    const root = join(temp, 'project');
    const taskId = 'native-terminal';
    const cli = (...args: string[]) =>
      exec(process.execPath, [resolve('dist/apps/cli/src/main.js'), 'terminal', ...args], {
        windowsHide: true,
      });
    let control: PipeDaemonClient | undefined;
    let server: Awaited<ReturnType<typeof openSessionServer>> | undefined;
    const options = {
      dataDir,
      daemonPath: resolve('dist/apps/daemon/src/main.js'),
      nodePath: process.execPath,
    };
    try {
      await mkdir(root);
      control = await PipeDaemonClient.connect(options);
      await seedResourcePool(
        { handle: (method, raw, id) => control!.request(method, raw, id) },
        {
          id: 'pty-offline',
          model: 'offline-pty',
        },
      );
      const transcript: SessionTranscript = {
        format: 'horae-transcript-v1',
        sourceSessionId: 'pty-fixture',
        sourceRevision: 1,
        goal: 'Local terminal integration',
        mode: 'coding',
        messages: [],
      };
      const attachServer = async () => {
        const token = randomBytes(32).toString('base64url');
        server = await openSessionServer(control!, { token, port: 0 });
        return new HoraeClient({ server: server.url, token });
      };
      const first = await attachServer();
      await first.importArchive({
        requestId: taskId,
        archive: {
          transcript,
          sha256: createHash('sha256').update(canonicalJson(transcript)).digest('hex'),
        },
      });
      const launch = { requestId: 'pty-open', grantVersion: 1, columns: 80, rows: 24 };
      await expect(first.openTerminal(taskId, launch)).rejects.toMatchObject({
        code: 'PTY_GRANT_REQUIRED',
      });
      await cli('grant', taskId, root, '--data-dir', dataDir);
      const grant = (await first.terminalGrant(taskId))!;
      expect(grant.root).toBe(await realpath(root));
      launch.grantVersion = grant.version;
      const opened = await first.openTerminal(taskId, launch);
      expect(opened).toMatchObject({
        backend: 'conpty',
        state: 'RUNNING',
        ownerRevision: 0,
        processId: expect.any(Number),
      });
      expect(await first.openTerminal(taskId, launch)).toMatchObject({
        processId: opened.processId,
      });
      await expect(first.openTerminal(taskId, { ...launch, columns: 81 })).rejects.toMatchObject({
        code: 'PTY_LAUNCH_CONFLICT',
      });
      const ref = { sessionId: taskId, terminalId: opened.terminalId };
      const owner = await first.attachTerminal(ref, 0);
      await first.writeTerminal(
        ref,
        owner,
        1,
        "$horaeCheck = 1; [Console]::WriteLine(('PTY_' + 'READY:' + $horaeCheck))\r",
      );
      const firstOutput = await waitForOutput(first, ref, 0, /PTY_READY:1/);
      await server!.close();

      const second = await attachServer();
      const resumed = (await second.readTerminal(ref, firstOutput.after)).terminal;
      expect(resumed.processId).toBe(opened.processId);
      const transferred = await second.attachTerminal(ref, resumed.ownerRevision);
      await expect(second.writeTerminal(ref, owner, 2, 'old input')).rejects.toMatchObject({
        code: 'PTY_INPUT_NOT_OWNED',
      });
      await expect(second.attachTerminal(ref, resumed.ownerRevision)).rejects.toMatchObject({
        code: 'PTY_OWNER_CONFLICT',
      });
      await second.resizeTerminal(ref, transferred, { columns: 99, rows: 32 });
      const input =
        "$horaeCheck++; [Console]::WriteLine(('PTY_' + 'NEXT:' + $horaeCheck + ':' + [Console]::WindowWidth))\r";
      await second.writeTerminal(ref, transferred, 1, input);
      await second.writeTerminal(ref, transferred, 1, input);
      const nextOutput = await waitForOutput(second, ref, firstOutput.after, /PTY_NEXT:2:99/);
      // Use built-in .NET operations so the shell need not discover or load
      // any modules. The second tick proves the loop is already running.
      await second.writeTerminal(
        ref,
        transferred,
        2,
        'for ($tick = 1; $tick -le 100; $tick++) { ' +
          "[Console]::WriteLine(('PTY_' + 'WAIT:' + $tick)); [Threading.Thread]::Sleep(250) }\r",
      );
      const waiting = await waitForOutput(second, ref, nextOutput.after, /PTY_WAIT:2\b/);
      await second.writeTerminal(ref, transferred, 3, '\x03');
      // PowerShell flushes pending input when interrupting the loop.
      // ConPTY may move the cursor instead of writing a trailing space.
      const prompt = await waitForOutput(second, ref, waiting.after, /PS [^\r\n>]+>/);
      await second.writeTerminal(
        ref,
        transferred,
        4,
        "[Console]::WriteLine(('PTY_' + 'INTERRUPTED:' + $horaeCheck + ':' + $tick + '!'))\r",
      );
      const interrupted = await waitForOutput(
        second,
        ref,
        prompt.after,
        /PTY_INTERRUPTED:2:(\d+)!/,
      );
      expect(Number(interrupted.match[1])).toBeGreaterThanOrEqual(2);
      expect(Number(interrupted.match[1])).toBeLessThanOrEqual(100);

      const node = process.execPath.replaceAll("'", "''");
      await second.writeTerminal(
        ref,
        transferred,
        5,
        `& '${node}' -e "console.log('PTY_' + 'CHILD:' + process.pid);setTimeout(()=>{},60000)"\r`,
      );
      const { match } = await waitForOutput(second, ref, interrupted.after, /PTY_CHILD:(\d+)/);
      const childPid = Number(match[1]);
      await cli('revoke', taskId, '--data-dir', dataDir);
      const exited = await vi.waitFor(
        async () => {
          const terminal = (await second.readTerminal(ref)).terminal;
          expect(terminal).toMatchObject({ state: 'EXITED', reason: 'grant-changed' });
          expect(() => process.kill(childPid, 0)).toThrow();
          return terminal;
        },
        { timeout: 10_000, interval: 100 },
      );
      const continued = await second.readTerminal(ref, exited.outputEnd);
      expect(continued.terminal.exitCode).toBeTypeOf('number');
      expect(continued.truncated).toBe(false);
    } finally {
      await server?.close();
      await control?.shutdown().catch(() => {});
      await control?.close();
      if (
        dirname(resolve(temp)) !== resolve(tmpdir()) ||
        !basename(temp).startsWith('horae-conpty-')
      )
        throw new Error('UNSAFE_TEST_CLEANUP');
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  },
  60_000,
);
