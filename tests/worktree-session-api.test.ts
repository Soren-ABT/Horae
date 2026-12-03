import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { openSessionServer } from '../dist/packages/control/src/session-server.js';
import { PipeAuthenticator } from '../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../dist/packages/host/src/index.js';
import { nativeToolWireName } from '../packages/providers/src/native-conversation.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import type { PermissionStateView } from '../packages/contracts/src/sandbox.js';
import { HoraeClient } from '../packages/sdk/src/index.js';
import { seedResourcePool } from './helpers/desktop-resources.js';

const exec = promisify(execFile);

function reply(text: string, output: unknown[] = []) {
  const events = [
    ...(text ? [{ type: 'response.output_text.delta', delta: text }] : []),
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        model: 'offline-worktree',
        output,
        service_tier: 'default',
        usage: {
          input_tokens: 6,
          output_tokens: 2,
          total_tokens: 8,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      },
    },
  ];
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test.skipIf(process.platform !== 'win32')(
  'binds a native worktree, analyzes its files and releases authorized edits through HTTP',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-worktree-session-'));
    const dataDir = join(root, 'profile');
    const repository = join(root, 'repo');
    const checkout = join(root, 'checkout');
    const taskId = 'bound-worktree-session';
    const key = randomBytes(32);
    const token = randomBytes(32).toString('base64url');
    let kernel: KernelClient | undefined;
    let service: DesktopService | undefined;
    let pipe: NativePipeServer | undefined;
    let server: Awaited<ReturnType<typeof openSessionServer>> | undefined;
    let calls = 0;
    let reviewCalls = 0;
    const actorErrors: string[] = [];
    const task = () => service!.handle('desktop.userTask', { taskId }) as Promise<UserTaskView>;
    try {
      await exec('git', ['init', repository]);
      await writeFile(join(repository, 'source.ts'), 'export const before = true;\n');
      const tsLine = 'export const misuse: number = before;';
      await writeFile(
        join(repository, 'consumer.ts'),
        `import { before } from './source';\n${tsLine}\n`,
      );
      const pyLine = 'value: str = threshold()';
      await writeFile(
        join(repository, 'consumer.py'),
        `from thresholds import threshold\n${pyLine}\n`,
      );
      await writeFile(join(repository, 'thresholds.py'), 'def threshold() -> int:\n    return 7\n');
      const goLine = 'var result string = Threshold';
      await writeFile(join(repository, 'go.mod'), 'module example.com/acceptance\n\ngo 1.24.0\n');
      await writeFile(join(repository, 'consumer.go'), `package acceptance\n${goLine}\n`);
      await writeFile(
        join(repository, 'threshold.go'),
        'package acceptance\n\nconst Threshold = 7\n',
      );
      await exec('git', ['-C', repository, 'add', '--all']);
      await exec('git', [
        '-C',
        repository,
        '-c',
        'user.name=Horae Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'Initial',
      ]);

      kernel = await KernelClient.open(dataDir);
      const request = kernel.request.bind(kernel);
      vi.spyOn(kernel, 'request').mockImplementation(async <T>(kind: string, input?: unknown) => {
        try {
          return await request<T>(kind, input);
        } catch (error) {
          actorErrors.push(`${kind}: ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        }
      });
      service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
        async modelFetch(_url, init) {
          if (String(init?.body).includes('Independently review this pending tool effect')) {
            reviewCalls++;
            const body = String(init?.body);
            if (body.includes('reviewer-invalid.txt')) return reply('Invalid unstructured output');
            expect(body).toContain(reviewCalls === 1 ? 'from-agent.txt' : 'reviewer-created.txt');
            expect(body).not.toContain('Create from-agent.txt');
            expect(body).not.toContain('workspace-authorized.txt');
            expect(body).not.toContain(nativeToolWireName('workspace.edit'));
            return reply(
              JSON.stringify({
                recommendation: 'LOW_RISK',
                evidence: 'Only one newly created file is described.',
              }),
            );
          }
          const call = ++calls;
          if (call === 1) return reply('Ready for the selected project.');
          if ([3, 5, 8].includes(call)) return reply('The edit has completed.');
          if (call === 6) {
            const request = String(init?.body);
            expect(request).toContain('Create workspace-authorized.txt');
            expect(request).not.toContain('Create from-agent.txt');
            return reply('The retained conversation is ready.');
          }
          const workspace = (await task()).workspace!;
          const name = nativeToolWireName('workspace.edit');
          expect(JSON.parse(String(init?.body)).tools).toContainEqual(
            expect.objectContaining({ name }),
          );
          return reply('', [
            {
              type: 'function_call',
              id: 'worktree-edit-item-' + call,
              call_id: 'worktree-edit-call-' + call,
              name,
              arguments: JSON.stringify({
                expectedRevisionHash: workspace.revisionHash,
                edits: [
                  {
                    op: 'create',
                    path:
                      (
                        {
                          2: 'workspace-authorized.txt',
                          7: 'reviewer-created.txt',
                          9: 'reviewer-invalid.txt',
                        } as Record<number, string>
                      )[call] ?? 'from-agent.txt',
                    expectedHash: null,
                    content: 'verified\n',
                  },
                ],
              }),
            },
          ]);
        },
      });
      await seedResourcePool(service, {
        id: 'worktree-offline',
        model: 'offline-worktree',
        nativeTools: true,
        maxSteps: 2,
      });
      const identity = {
        protocolVersion: 1,
        instanceId: randomUUID(),
        dataDirHash: dataDirectoryHash(dataDir),
        ownerEpoch: (await kernel.info()).ownerEpoch,
      } as const;
      const auth = new PipeAuthenticator(key, identity, (method, params, requestId) =>
        method === 'ping' ? Promise.resolve(identity) : service!.handle(method, params, requestId),
      );
      const pipeName = 'horae-worktree-' + identity.instanceId;
      pipe = await NativePipeServer.open({
        name: pipeName,
        onRequest: (bytes) => auth.handle(bytes),
      });
      await writeFile(
        endpointPath(dataDir),
        JSON.stringify({
          ...identity,
          pipeName,
          encryptedToken: Buffer.from(await protectSecret(key)).toString('base64'),
        }),
      );
      server = await openSessionServer(
        {
          request: <T>(method: string, params?: unknown, requestId?: string) =>
            service!.handle(method, params, requestId) as Promise<T>,
        },
        { token, port: 0 },
      );
      const api = new HoraeClient({ server: server.url, token });
      const ref = await api.start({
        requestId: taskId,
        prompt: 'Start a repository change',
        mode: 'coding',
      });
      expect((await Array.fromAsync(api.events(ref))).at(-1)).toMatchObject({
        type: 'run.status',
        run: { outcome: 'DELIVERED' },
      });
      const cli = (...args: string[]) =>
        exec(process.execPath, [
          resolve('dist/apps/cli/src/main.js'),
          'worktree',
          ...args,
          '--data-dir',
          dataDir,
        ]);
      await cli('add', repository, checkout);
      await cli('bind', repository, checkout, '--session', taskId, '--edit');
      expect((await task()).workspace?.state).toBe('ACTIVE');
      const activeRevision = (await task()).workspace!.revisionHash;
      if (process.env.HORAE_NATIVE_SANDBOX_HELPER) {
        const script = [
          "const fs = require('node:fs');",
          "if (!fs.readFileSync('source.ts', 'utf8').includes('before = true')) process.exit(4);",
          "try { fs.writeFileSync('sandbox-generated.txt', 'sandbox output'); console.log('wrote'); } catch { console.log('read-only'); }",
        ].join(' ');
        const request = {
          argv: ['node', '-e', script],
          revisionHash: activeRevision,
          exportPaths: ['sandbox-generated.txt'],
        };
        expect(await api.runSandbox(taskId, request)).toMatchObject({
          launchConfirmed: true,
          mechanism: 'appcontainer',
          exitCode: 0,
          stdout: 'read-only\n',
          files: [{ path: 'sandbox-generated.txt', status: 'MISSING' }],
        });
        expect(
          await api.runSandbox(taskId, {
            argv: ['cmd.exe', '/d', '/c', 'echo', 'ready'],
            revisionHash: activeRevision,
          }),
        ).toMatchObject({
          launchConfirmed: true,
          mechanism: 'appcontainer',
          exitCode: 0,
          stdout: 'ready\r\n',
          stderr: '',
        });
        const result = await api.runSandbox(taskId, { ...request, access: 'WORKSPACE_WRITE' });
        expect(result).toMatchObject({
          launchConfirmed: true,
          exitCode: 0,
          stdout: 'wrote\n',
          files: [{ path: 'sandbox-generated.txt', status: 'EXPORTED' }],
        });
        expect(Buffer.from(result.files[0]!.dataBase64!, 'base64').toString()).toBe(
          'sandbox output',
        );
        await expect(readFile(join(checkout, 'sandbox-generated.txt'))).rejects.toHaveProperty(
          'code',
          'ENOENT',
        );
        const visible = await exec(
          process.execPath,
          [
            resolve('dist/apps/cli/src/main.js'),
            'sandbox',
            'run',
            taskId,
            '--argv',
            JSON.stringify(['node', '-e', 'console.log("sandbox CLI ready")']),
            '--server',
            server.url,
          ],
          { env: { ...process.env, HORAE_SERVER_TOKEN: token } },
        );
        expect(JSON.parse(visible.stdout)).toMatchObject({
          launchConfirmed: true,
          stdout: 'sandbox CLI ready\n',
        });
      }
      expect(
        await api.workspaceLanguage(taskId, {
          path: 'consumer.ts',
          operation: 'diagnostics',
          revisionHash: activeRevision,
        }),
      ).toMatchObject({
        status: 'READY',
        revisionHash: activeRevision,
        provider: { name: 'typescript' },
        diagnostics: [{ code: 'TS2322' }],
      });
      for (const { path, definition, symbol, line, provider } of [
        {
          path: 'consumer.ts',
          definition: 'source.ts',
          symbol: 'before',
          line: tsLine,
          provider: 'typescript',
        },
        {
          path: 'consumer.py',
          definition: 'thresholds.py',
          symbol: 'threshold',
          line: pyLine,
          provider: 'pyright',
        },
        ...(process.env.HORAE_GOPLS_EXECUTABLE
          ? [
              {
                path: 'consumer.go',
                definition: 'threshold.go',
                symbol: 'Threshold',
                line: goLine,
                provider: 'gopls',
              },
            ]
          : []),
      ]) {
        const position = { line: 1, character: line.indexOf(symbol) };
        const diagnosed = await api.workspaceLanguage(taskId, { path, operation: 'diagnostics' });
        expect(diagnosed, `${provider} diagnostics`).toMatchObject({
          status: 'READY',
          provider: { name: provider },
          diagnostics: [{ severity: 'ERROR' }],
        });
        const located = await api.workspaceLanguage(taskId, {
          path,
          operation: 'definition',
          position,
        });
        expect(located, `${provider} definition`).toMatchObject({
          status: 'READY',
          locations: expect.arrayContaining([expect.objectContaining({ path: definition })]),
        });
        const refs = await api.workspaceLanguage(taskId, {
          path,
          operation: 'references',
          position,
        });
        expect(refs, `${provider} references`).toMatchObject({
          status: 'READY',
          locations: expect.arrayContaining([
            expect.objectContaining({ path }),
            expect.objectContaining({ path: definition }),
          ]),
        });
        const hover = await api.workspaceLanguage(taskId, { path, operation: 'hover', position });
        expect(hover, `${provider} hover`).toMatchObject({
          status: 'READY',
          hover: { text: expect.stringContaining(symbol) },
        });
      }
      await expect(
        api.workspaceLanguage(taskId, {
          path: 'consumer.ts',
          operation: 'diagnostics',
          revisionHash: 'f'.repeat(64),
        }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_LANGUAGE_CHANGED' });
      const permission = (await service.handle('desktop.getPermissionState', {
        taskId,
      })) as PermissionStateView;
      await service.handle('desktop.setPermission', {
        taskId,
        expectedRevision: permission.revision,
        ruleEdit: {
          scope: 'TASK',
          expectedRevision: 0,
          text: 'ask workspace.edit path **\nallow workspace.edit path workspace-authorized.txt',
        },
      });
      const initialized = await api.session(taskId);
      const inBounds = await api.submit(taskId, {
        requestId: 'bound-edit-default',
        prompt: 'Create workspace-authorized.txt',
        fence: initialized.fence,
        maxSteps: 2,
      });
      const firstEdit = { sessionId: taskId, runId: inBounds.runId! };
      const completed = (await Array.fromAsync(api.events(firstEdit))).at(-1);
      expect(completed, JSON.stringify(actorErrors)).toMatchObject({
        type: 'run.status',
        run: { outcome: 'DELIVERED' },
      });
      expect(
        (await api.approvals(taskId)).approvals.filter((item) => item.runId === firstEdit.runId),
      ).toEqual([]);
      const session = await api.session(taskId);
      const submission = await api.submit(taskId, {
        requestId: 'bound-edit',
        prompt: 'Create from-agent.txt',
        fence: session.fence,
        maxSteps: 2,
      });
      const run = { sessionId: taskId, runId: submission.runId! };
      const beforeApproval = (await Array.fromAsync(api.events(run))).at(-1);
      const waiting = await task();
      expect(
        beforeApproval,
        JSON.stringify({
          calls,
          actorErrors,
          run: waiting.run,
          operations: waiting.view.operations.map(({ status, effect, id }) => ({
            status,
            effect,
            id,
          })),
          tools: waiting.toolRequests.map(({ state, reason }) => ({ state, reason })),
        }),
      ).toMatchObject({
        type: 'run.status',
        run: { outcome: 'WAITING_APPROVAL' },
      });
      const pending = (await api.approvals(taskId)).approvals.find(
        (item) => item.status === 'PENDING',
      )!;
      expect(pending).toMatchObject({ tool: 'workspace.edit', runId: run.runId });
      const reviewInput = {
        modelEntryId: 'worktree-offline-model',
        policyRevision: pending.policyRevision,
      };
      const [review, replayedReview] = await Promise.all([
        api.startApprovalReview(taskId, pending.id, reviewInput),
        api.startApprovalReview(taskId, pending.id, reviewInput),
      ]);
      expect(review.id).toBe(replayedReview.id);
      await expect
        .poll(() => api.approvalReview(taskId, pending.id), { timeout: 8000 })
        .toMatchObject({ state: 'REVIEWED', finding: { recommendation: 'LOW_RISK' } });
      expect(reviewCalls).toBe(1);
      await expect(api.approvalReview('foreign-session', pending.id)).rejects.toMatchObject({
        code: 'APPROVAL_REVIEW_NOT_FOUND',
      });
      expect(
        (await api.approvals(taskId)).approvals.find(({ id }) => id === pending.id)?.status,
      ).toBe('PENDING');
      await expect(readFile(join(checkout, 'from-agent.txt'))).rejects.toHaveProperty(
        'code',
        'ENOENT',
      );
      await api.decide(taskId, pending.id, {
        requestId: 'bound-approval',
        policyRevision: pending.policyRevision,
        decision: 'APPROVE',
      });
      const replay = await Array.fromAsync(api.events(run));
      expect(replay).toContainEqual(
        expect.objectContaining({ type: 'tool.started', name: 'workspace.edit' }),
      );
      expect(replay.at(-1)).toMatchObject({ type: 'run.status', run: { outcome: 'DELIVERED' } });
      expect(
        await service.handle('desktop.userWorkspaceFile', {
          taskId,
          revisionHash: (await task()).workspace!.revisionHash,
          side: 'HEAD',
          path: 'from-agent.txt',
        }),
      ).toMatchObject({ text: 'verified\n' });

      const checkpoints = await api.checkpoints(taskId);
      expect(checkpoints.checkpoints.map(({ excerpt }) => excerpt)).toEqual([
        'Start a repository change',
        'Create workspace-authorized.txt',
        'Create from-agent.txt',
      ]);
      const beforeSecondEdit = checkpoints.checkpoints.at(-1)!;
      expect(beforeSecondEdit.workspaceRevisionHash).toMatch(/^[a-f0-9]{64}$/);
      expect(
        (await api.checkpoints(taskId, checkpoints.checkpoints[1]!.sequence)).checkpoints,
      ).toEqual([beforeSecondEdit]);
      const restore = {
        requestId: 'restore-before-second-edit',
        expectedRevision: checkpoints.revision,
        beforeSequence: beforeSecondEdit.sequence,
      };
      const manualFile = join(checkout, 'source.ts');
      const generatedFile = join(checkout, 'from-agent.txt');
      await writeFile(manualFile, 'export const manual = true;\n');
      await writeFile(generatedFile, 'manual change to the generated file\n');
      const headBeforeConflict = (await task()).workspace!.revisionHash;
      await expect(api.rewindFiles(taskId, restore)).rejects.toMatchObject({
        code: 'WORKSPACE_DISK_CONFLICT',
      });
      expect((await task()).workspace!.revisionHash).toBe(headBeforeConflict);
      expect(await readFile(generatedFile, 'utf8')).toBe('manual change to the generated file\n');

      await writeFile(generatedFile, 'verified\n');
      const rewind = await api.rewindFiles(taskId, restore);
      expect(rewind).toMatchObject({
        sessionId: taskId,
        checkpointSequence: beforeSecondEdit.sequence,
        restoredPaths: 1,
      });
      expect(rewind.workspaceRevisionHash).not.toBe(headBeforeConflict);
      expect(await api.rewindFiles(taskId, restore)).toEqual(rewind);
      await expect(readFile(generatedFile)).rejects.toHaveProperty('code', 'ENOENT');
      expect(await readFile(manualFile, 'utf8')).toBe('export const manual = true;\n');
      expect(await readFile(join(checkout, 'workspace-authorized.txt'), 'utf8')).toBe('verified\n');
      expect((await api.result(run)).lastMessage?.text).toBe('The edit has completed.');
      expect(calls).toBe(5);

      const afterRewind = await api.checkpoints(taskId);
      const historyInput = {
        ...restore,
        expectedRevision: afterRewind.revision,
        requestId: 'rewind-conversation-only',
        scope: 'conversation' as const,
      };
      const history = await api.rewind(taskId, historyInput);
      expect(history).toMatchObject({ sourceSessionId: taskId, restoredPaths: 0 });
      expect(history.sessionId).not.toBe(taskId);
      expect(await api.rewind(taskId, historyInput)).toEqual(history);
      const sourceMessages = (await api.archive(taskId)).transcript.messages;
      expect((await api.archive(history.sessionId)).transcript.messages.map((m) => m.text)).toEqual(
        sourceMessages.filter((m) => m.sequence < beforeSecondEdit.sequence).map((m) => m.text),
      );
      const branch = await api.session(history.sessionId);
      const continuation = await api.submit(branch.id, {
        requestId: 'continue-rewound-history',
        prompt: 'Continue from the retained conversation.',
        fence: branch.fence,
        maxSteps: 1,
      });
      expect(continuation.runId).toBeTypeOf('string');
      const continued = { sessionId: branch.id, runId: continuation.runId! };
      expect((await Array.fromAsync(api.events(continued))).at(-1)).toMatchObject({
        type: 'run.status',
        run: { outcome: 'DELIVERED' },
      });
      expect(calls).toBe(6);
      const earlierFile = join(checkout, 'workspace-authorized.txt');
      const both = {
        requestId: 'rewind-conversation-with-files',
        expectedRevision: afterRewind.revision,
        beforeSequence: checkpoints.checkpoints[1]!.sequence,
        scope: 'both' as const,
      };
      await expect(api.rewind(taskId, { ...both, continuationId: taskId })).rejects.toMatchObject({
        code: 'ID_CONFLICT',
      });
      expect((await api.session(taskId)).revision).toBe(afterRewind.revision);
      expect(await readFile(earlierFile, 'utf8')).toBe('verified\n');
      const combined = await api.rewind(taskId, both);
      expect(combined).toMatchObject({ sourceSessionId: taskId, restoredPaths: 1 });
      expect(combined.sessionId).not.toBe(history.sessionId);
      await expect(readFile(earlierFile)).rejects.toHaveProperty('code', 'ENOENT');
      expect(await readFile(manualFile, 'utf8')).toBe('export const manual = true;\n');
      expect(
        (await api.archive(combined.sessionId)).transcript.messages.map((m) => m.text),
      ).toEqual(['Ready for the selected project.']);
      expect(calls).toBe(6);
      expect(await api.approvalReviewerPolicy(taskId)).toMatchObject({
        revision: 0,
        modelEntryId: null,
      });
      const automatic = {
        expectedRevision: 0,
        modelEntryId: 'worktree-offline-model',
        maxReviews: 2,
        autoApproveNewFiles: ['reviewer-created.txt', 'reviewer-invalid.txt'],
      };
      expect(await api.configureApprovalReviewer(taskId, automatic)).toMatchObject({ revision: 1 });
      expect(await api.configureApprovalReviewer(taskId, automatic)).toMatchObject({ revision: 1 });
      const automaticRun = await api.submit(taskId, {
        requestId: 'automatically-reviewed-file',
        prompt: 'Create a file from the reviewer allowlist.',
        fence: (await api.session(taskId)).fence,
        maxSteps: 2,
      });
      await expect
        .poll(() => api.result({ sessionId: taskId, runId: automaticRun.runId! }), {
          timeout: 8000,
        })
        .toMatchObject({ run: { outcome: 'DELIVERED' } });
      expect(await readFile(join(checkout, 'reviewer-created.txt'), 'utf8')).toBe('verified\n');
      const automaticallyReleased = (await api.approvals(taskId)).approvals.find(
        (item) => item.runId === automaticRun.runId,
      )!;
      expect(automaticallyReleased).toMatchObject({
        status: 'RELEASED',
        decisionSource: 'model-reviewer',
      });
      expect((await api.approvalReview(taskId, automaticallyReleased.id)).id).toBe(
        automaticallyReleased.reviewId,
      );
      const failed = await api.submit(taskId, {
        requestId: 'invalid-reviewer-output',
        prompt: 'Create the file whose reviewer returns an invalid response.',
        fence: (await api.session(taskId)).fence,
        maxSteps: 1,
      });
      const activeApproval = () =>
        api
          .approvals(taskId)
          .then(({ approvals }) => approvals.find((item) => item.runId === failed.runId));
      await expect.poll(activeApproval, { timeout: 8000 }).toMatchObject({ status: 'PENDING' });
      const fallbackId = (await activeApproval())!.id;
      await expect
        .poll(() => api.approvalReview(taskId, fallbackId).catch(() => null), { timeout: 8000 })
        .toMatchObject({ state: 'NEEDS_USER', fallback: 'INVALID_RESULT' });
      expect((await activeApproval())?.status).toBe('PENDING');
      await expect(readFile(join(checkout, 'reviewer-invalid.txt'))).rejects.toHaveProperty(
        'code',
        'ENOENT',
      );
      expect(reviewCalls).toBe(3);
    } finally {
      await server?.close();
      await pipe?.close();
      await service?.stopActive();
      await kernel?.close();
      key.fill(0);
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
  60_000,
);
