import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { expect, test } from 'vitest';
import { openCompanionServer } from '../dist/packages/control/src/companion-server.js';
import { PipeAuthenticator } from '../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../dist/packages/control/src/pipe-server.js';
import { openUnixControl } from '../dist/packages/control/src/unix-control.js';
import { NativePipeServer, protectSecret } from '../dist/packages/host/src/index.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import type { RunRef } from '../packages/sdk/src/index.js';
import { nativeToolWireName } from '../packages/providers/src/native-conversation.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { recordedResponse, replayHarness } from './helpers/harness-replay.js';

const exec = promisify(execFile);
const cli = resolve('dist/apps/cli/src/main.js');
const browserChannel = process.env.HORAE_MCP_APP_BROWSER_CHANNEL;
const recording = JSON.parse(
  await readFile(new URL('./fixtures/harness-replay-v1.json', import.meta.url), 'utf8'),
) as {
  initialPrompt: string;
  prompt: string;
  settledText: string;
  tool: string;
  edits: unknown[];
  originalTree: Record<string, string>;
  expectedTree: Record<string, string>;
};

function connectAcp(cwd: string, directory: string) {
  const child = spawn(process.execPath, [cli, 'acp', '--data-dir', directory], {
    cwd,
    windowsHide: true,
  });
  const stopped = once(child, 'close');
  let id = 0;
  let stderr = '';
  let pending: ReturnType<typeof Promise.withResolvers<any>> | undefined;
  const updates: unknown[] = [];
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr = (stderr + text).slice(-1200);
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const reply = JSON.parse(line);
    if (reply.method === 'session/update') updates.push(reply.params.update);
    if (reply.id === id) {
      if (reply.error) pending?.reject(new Error(JSON.stringify(reply.error)));
      else pending?.resolve(reply.result);
    }
  });
  void stopped.then(() => pending?.reject(new Error(`ACP process closed ${stderr}`)));
  return {
    updates,
    request(method: string, params: unknown) {
      pending = Promise.withResolvers<any>();
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      return pending.promise;
    },
    async close() {
      child.stdin.end();
      await stopped;
    },
  };
}

async function readTree(directory: string, prefix = ''): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === '.git' && !prefix) continue;
    const key = prefix + entry.name;
    if (entry.isDirectory())
      Object.assign(tree, await readTree(join(directory, entry.name), key + '/'));
    else if (entry.isFile())
      tree[key] = (await readFile(join(directory, entry.name))).toString('base64');
    else throw new Error(`Unexpected replay entry ${key}`);
  }
  return tree;
}

test.runIf(!!browserChannel)(
  'replays one recording through CLI, SDK, ACP and Web with independent worktree bytes',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-four-entry-replay-'));
    const repository = join(root, 'repository');
    const dataDir = join(root, 'profile');
    let harness: Awaited<ReturnType<typeof replayHarness>> | undefined;
    let pipe: { close(): Promise<void> } | undefined;
    let web: Awaited<ReturnType<typeof openCompanionServer>> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    let acp: ReturnType<typeof connectAcp> | undefined;
    let taskId = '';
    let step = 0;
    const view = (sessionId: string) =>
      harness!.kernel.request<UserTaskView>('control.userTask', { taskId: sessionId });
    try {
      await exec('git', ['init', repository]);
      for (const [file, bytes] of Object.entries(recording.originalTree)) {
        const path = join(repository, file);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, Buffer.from(bytes, 'base64'));
      }
      await exec('git', ['-C', repository, 'config', 'core.autocrlf', 'false']);
      await exec('git', ['-C', repository, 'add', '.']);
      await exec('git', [
        '-C',
        repository,
        '-c',
        'user.name=Horae Replay',
        '-c',
        'user.email=replay@example.invalid',
        'commit',
        '-m',
        'Frozen workspace',
      ]);

      harness = await replayHarness(dataDir, async (_url, init) => {
        const request = String(init?.body);
        if (!request.includes(recording.prompt)) {
          expect(request).toContain(recording.initialPrompt);
          return recordedResponse('Workspace ready.');
        }
        step++;
        if (step === 2) {
          expect(request).toContain('replay-write');
          expect(request).toContain('out/result.txt');
          return recordedResponse(recording.settledText);
        }
        expect(step).toBe(1);
        const name = nativeToolWireName(recording.tool);
        expect(JSON.parse(request).tools).toContainEqual(expect.objectContaining({ name }));
        return recordedResponse('', [
          {
            type: 'function_call',
            id: 'replay-item',
            call_id: 'replay-write',
            name,
            arguments: JSON.stringify({
              expectedRevisionHash: (await view(taskId)).workspace!.revisionHash,
              edits: recording.edits,
            }),
          },
        ]);
      });

      const { client, control, token, url } = harness;
      const identity = {
        protocolVersion: 1,
        instanceId: randomUUID(),
        dataDirHash: dataDirectoryHash(dataDir),
        ownerEpoch: (await harness.kernel.info()).ownerEpoch,
      } as const;
      const key = randomBytes(32);
      const auth = new PipeAuthenticator(key, identity, (method, params, requestId) =>
        method === 'ping' ? Promise.resolve(identity) : control.request(method, params, requestId),
      );
      const pipeName = 'horae-replay-' + identity.instanceId;
      const pipeOptions = {
        name: pipeName,
        onRequest: (bytes: Uint8Array) => auth.handle(bytes),
        onError: () => {},
      };
      const win = process.platform === 'win32';
      pipe = win ? await NativePipeServer.open(pipeOptions) : await openUnixControl(pipeOptions);
      const secret = win
        ? { encryptedToken: Buffer.from(await protectSecret(key)).toString('base64') }
        : { unixToken: key.toString('base64') };
      await writeFile(endpointPath(dataDir), JSON.stringify({ ...identity, pipeName, ...secret }), {
        mode: 0o600,
      });
      web = await openCompanionServer(control, { port: 0 });
      browser = await chromium.launch({ channel: browserChannel! });
      acp = connectAcp(repository, dataDir);
      await acp.request('initialize', { protocolVersion: 1 });
      const acpSession = (await acp.request('session/new', { cwd: repository, mcpServers: [] }))
        .sessionId as string;
      const acpPrompt = (text: string) =>
        acp!.request('session/prompt', { sessionId: acpSession, prompt: [{ type: 'text', text }] });

      const snapshots: unknown[] = [];
      const runCli = (...args: string[]) =>
        exec(process.execPath, [cli, ...args], {
          env: { ...process.env, HORAE_SERVER_TOKEN: token },
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        });
      for (const entry of ['cli', 'sdk', 'acp', 'web'] as const) {
        taskId = entry === 'acp' ? acpSession : `replay-${entry}`;
        step = 0;
        if (entry === 'acp')
          expect(await acpPrompt(recording.initialPrompt)).toEqual({ stopReason: 'end_turn' });
        else {
          const initial = await client.start({
            requestId: taskId,
            prompt: recording.initialPrompt,
            mode: 'coding',
          });
          expect((await Array.fromAsync(client.events(initial))).at(-1)).toMatchObject({
            run: { outcome: 'DELIVERED' },
          });
        }
        const checkout = join(root, `checkout-${entry}`);
        await runCli('worktree', 'add', repository, checkout, '--data-dir', dataDir);
        await runCli(
          'worktree',
          'bind',
          repository,
          checkout,
          '--session',
          taskId,
          '--edit',
          '--data-dir',
          dataDir,
        );
        let ref: RunRef;
        if (entry === 'cli') {
          const process = await runCli(
            'exec',
            '--server',
            url,
            '--session',
            taskId,
            '--request-id',
            'from-cli',
            '--json',
            recording.prompt,
          );
          const frames = process.stdout
            .trim()
            .split(/\r?\n/)
            .map((line) => JSON.parse(line));
          expect(frames.at(-1)).toMatchObject({
            type: 'run.status',
            run: { outcome: 'DELIVERED' },
          });
          ref = { sessionId: taskId, runId: frames[0].runId };
        } else if (entry === 'sdk') {
          const submission = await client.submit(taskId, {
            requestId: 'from-sdk',
            prompt: recording.prompt,
            fence: (await client.session(taskId)).fence,
          });
          ref = { sessionId: taskId, runId: submission.runId! };
          await Array.fromAsync(client.events(ref));
        } else if (entry === 'acp') {
          expect(await acpPrompt(recording.prompt)).toEqual({ stopReason: 'end_turn' });
          expect(acp.updates).toContainEqual(
            expect.objectContaining({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: recording.settledText },
            }),
          );
          ref = { sessionId: taskId, runId: (await client.session(taskId)).run!.id };
        } else {
          const pair = await client.companion({
            action: 'pair',
            taskId,
            label: 'Replay browser',
            access: 'control',
          });
          const page = await browser.newPage({
            viewport: { width: 390, height: 844 },
            isMobile: true,
          });
          try {
            await page.goto(`${web.origin}/attach#${pair.code}`);
            await page.getByText('Workspace ready.').waitFor();
            await page.getByRole('button', { name: '接管' }).click();
            await page.getByLabel('补充任务').fill(recording.prompt);
            await page.getByRole('button', { name: '发送' }).click();
            await page.getByText(recording.settledText).waitFor();
            ref = { sessionId: taskId, runId: (await client.session(taskId)).run!.id };
          } finally {
            await page.close();
          }
        }
        const result = await client.result(ref);
        const requests = (await view(taskId)).toolRequests.filter(
          (request) => request.call.name === recording.tool,
        );
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          state: 'SUCCEEDED',
          attempt: 1,
          resultArtifactHash: expect.any(String),
        });
        const artifacts = new ArtifactStore(dataDir, { readOnly: true });
        try {
          const resultBytes = artifacts.read(requests[0]!.resultArtifactHash!);
          expect(JSON.parse(resultBytes.toString('utf8'))).toMatchObject({ status: 'OK' });
        } finally {
          artifacts.close();
        }
        const frames = await Array.fromAsync(client.events(ref));
        const receipt = frames
          .filter((event) => event.type === 'tool.started' || event.type === 'tool.finished')
          .map((event) =>
            event.type === 'tool.started' ? [event.type, event.name] : [event.type, event.status],
          );
        expect(step).toBe(2);
        const tree = await readTree(checkout);
        expect(tree).toEqual(recording.expectedTree);
        snapshots.push({
          outcome: result.run.outcome,
          text: result.lastMessage?.text,
          receipt,
          tree,
        });
      }
      expect(snapshots).toEqual(
        Array(4).fill({
          outcome: 'DELIVERED',
          text: recording.settledText,
          receipt: [
            ['tool.started', recording.tool],
            ['tool.finished', 'OK'],
          ],
          tree: recording.expectedTree,
        }),
      );
      expect(await readTree(repository)).toEqual(recording.originalTree);
    } finally {
      await browser?.close();
      await web?.close();
      await acp?.close();
      await pipe?.close();
      await harness?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
  110_000,
);
