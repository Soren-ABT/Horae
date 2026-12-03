import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type {
  LocationCredential,
  LocationRecord,
} from '../packages/contracts/src/execution-location.js';
import { PreparedExecutionSchema } from '../packages/contracts/src/execution.js';
import {
  connectCloudRuntime,
  type CloudSdkLoaders,
} from '../packages/execution/src/cloud-runtime.js';
import { createInputArchive } from '../packages/execution/src/archive.js';
import {
  namedEnvironment,
  NamedExecutionBackend,
} from '../packages/execution/src/named-runtime.js';
import { sha256 } from '../packages/execution/src/remote-transport.js';
import { ArtifactStore } from '../packages/storage/src/index.js';

const cases = [
  [
    { kind: 'modal', app: 'fixture', image: 'python@sha256:' + '1'.repeat(64) },
    { kind: 'modal', tokenId: 'fixture', tokenSecret: 'offline' },
    { blockNetwork: true },
  ],
  [
    { kind: 'daytona', snapshot: 'fixture' },
    { kind: 'daytona', apiKey: 'offline' },
    { networkBlockAll: true, ephemeral: true, public: false },
  ],
  [
    { kind: 'vercel', teamId: 'fixture', projectId: 'fixture' },
    { kind: 'vercel', token: 'offline' },
    { networkPolicy: 'deny-all', persistent: false },
  ],
] as const;

test.each(cases)(
  'reconnects, verifies output and deletes a named cloud job via SDK contract $kind',
  async (backend, auth, isolation) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'horae-named-cloud-fixture-'));
    const snapshotFile = Buffer.from('sandbox input');
    const output = Buffer.from('execution log\n');
    const exported = Buffer.from('verified export');
    const stored = new Map<string, Buffer>();
    const grants: Array<Record<string, unknown>> = [];
    let current: { name: string; stamp: string } | null = null;
    let state = 'MISSING';
    let preparations = 0;
    let starts = 0;
    let deletions = 0;
    const missing = class NotFound extends Error {
      status = 404;
    };
    function assertCurrent(name: string) {
      if (!current || current.name !== name) throw new missing();
      return current;
    }
    function create(options: Record<string, unknown>) {
      expect(options).toMatchObject(isolation);
      const fields = (options.tags ?? options.labels) as { horae: string };
      current = { name: String(options.name), stamp: fields.horae };
      grants.push(options);
      return current;
    }
    function remove() {
      expect(current).not.toBeNull();
      current = null;
      deletions++;
    }
    function execute(input: string[]) {
      if (input[0] === 'rm') {
        stored.delete(input.at(-1)!);
        return '';
      }
      expect(input[0]).toBe('python3');
      const raw = input[3] === 'file' ? stored.get(input[4]!)! : Buffer.from(input[4]!, 'base64');
      if (input[3] === 'file') {
        expect(input[5]).toBe(sha256(raw));
        stored.delete(input[4]!);
      }
      const request = JSON.parse(raw.toString('utf8'));
      expect(request.native).toBe(false);
      if (request.action === 'prepare') {
        expect(sha256(Buffer.from(request.archive, 'base64'))).toBe(request.archiveHash);
        state = 'CREATED';
        preparations++;
      }
      if (request.action === 'start') {
        expect(state).toBe('CREATED');
        expect(request.argv).toEqual(['python3', '--version']);
        starts++;
        state = 'RUNNING';
      }
      if (request.action === 'stop') state = 'EXITED';
      if (request.action === 'collect') {
        const data = (raw: Buffer) => ({
          size: raw.length,
          hash: sha256(raw),
          data: raw.toString('base64'),
        });
        const entries = [
          { kind: 'log', stream: 'stdout', truncated: false, ...data(output) },
          { kind: 'log', stream: 'stderr', truncated: false, ...data(Buffer.alloc(0)) },
          { kind: 'file', path: 'out.txt', ...data(exported) },
          { kind: 'end', totalBytes: exported.length },
        ];
        stored.set(
          input.at(-1)!,
          Buffer.from(entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'),
        );
        return '';
      }
      return JSON.stringify({ phase: state, ...(state === 'EXITED' ? { exitCode: 137 } : {}) });
    }
    // Daytona takes a POSIX command line. Build argv from the quoting used by the adapter.
    function daytonaCommand(command: string) {
      const sentinel = '\u0000';
      return [...command.replaceAll("'\"'\"'", sentinel).matchAll(/'([^']*)'/gu)].map((item) =>
        item[1]!.replaceAll(sentinel, "'"),
      );
    }
    const modalSandbox = (ref: { name: string; stamp: string }) => ({
      sandboxId: 'sb-' + ref.name,
      getTags: async () => ({ horae: ref.stamp }),
      filesystem: {
        writeBytes: async (bytes: Buffer, path: string) => {
          stored.set(path, bytes);
        },
        readBytes: async (path: string) => stored.get(path)!,
      },
      exec: async (argv: string[]) => {
        const text = execute(argv);
        return {
          stdout: { readText: async () => text },
          stderr: { readText: async () => '' },
          wait: async () => 0,
        };
      },
      terminate: async () => {
        remove();
      },
    });
    const daytonaSandbox = (ref: { name: string; stamp: string }) => ({
      id: 'dt-' + ref.name,
      labels: { horae: ref.stamp },
      fs: {
        uploadFile: async (bytes: Buffer, path: string) => {
          stored.set(path, bytes);
        },
        downloadFile: async (path: string) => stored.get(path)!,
      },
      process: {
        executeCommand: async (argv: string) => ({
          exitCode: 0,
          result: execute(daytonaCommand(argv)),
        }),
      },
    });
    const vercelSandbox = (ref: { name: string; stamp: string }) => ({
      name: ref.name,
      tags: { horae: ref.stamp },
      persistent: false,
      writeFiles: async (files: { path: string; content: Buffer }[]) => {
        for (const file of files) stored.set(file.path, file.content);
      },
      readFileToBuffer: async ({ path }: { path: string }) => stored.get(path)!,
      runCommand: async ({ cmd, args, sudo }: { cmd: string; args: string[]; sudo: boolean }) => {
        expect(sudo).toBe(true);
        const text = execute([cmd, ...args]);
        return { exitCode: 0, stdout: async () => text, stderr: async () => '' };
      },
      delete: async () => {
        remove();
      },
    });
    class ModalClient {
      apps = { fromName: async () => ({ id: 'fixture-app' }) };
      images = { fromRegistry: (image: string) => image };
      sandboxes = {
        fromName: async (_app: string, name: string) => modalSandbox(assertCurrent(name)),
        create: async (_app: unknown, _image: unknown, options: Record<string, unknown>) =>
          modalSandbox(create(options)),
      };
      close() {}
    }
    class Daytona {
      v0 = {
        snapshot: { get: async () => ({ name: 'fixture' }) },
        get: async (name: string) => daytonaSandbox(assertCurrent(name)),
        create: async (options: Record<string, unknown>) => daytonaSandbox(create(options)),
        delete: async () => {
          remove();
        },
      };
      async [Symbol.asyncDispose]() {}
    }
    const sdk = {
      modal: async () => ({ ModalClient, NotFoundError: missing }),
      daytona: async () => ({ Daytona }),
      vercel: async () => ({
        Sandbox: {
          list: async () => [],
          get: async ({ name }: { name: string }) => vercelSandbox(assertCurrent(name)),
          create: async (options: Record<string, unknown>) => vercelSandbox(create(options)),
        },
      }),
    } as unknown as CloudSdkLoaders;
    const location: LocationRecord = {
      id: backend.kind + '-test',
      label: backend.kind,
      backend,
      revision: 1,
      configHash: '7'.repeat(64),
      credentialRef: 'offline-ref',
      active: true,
      updatedAt: 1,
    };
    const runtime = () =>
      new NamedExecutionBackend(dataDir, {
        resolve: async () => location,
        credential: async () => auth as LocationCredential,
        cloud: (selected, credentials) => connectCloudRuntime(selected, credentials, sdk),
      });
    let previous: NamedExecutionBackend | undefined;
    let restarted: NamedExecutionBackend | undefined;
    const artifacts = new ArtifactStore(dataDir);
    try {
      const environment = namedEnvironment(location);
      const request = {
        jobId: 'job',
        taskId: 'task',
        operationId: 'operation',
        workspaceRevisionHash: '9'.repeat(64),
        argv: ['python3', '--version'],
        outputLimitBytes: 1048576,
        timeoutMs: 30_000,
        exportPaths: ['out.txt'],
      };
      const inputEntries = [
        {
          path: 'in.txt',
          artifactHash: artifacts.put(snapshotFile).hash,
          size: snapshotFile.length,
        },
      ];
      const profileHash = sha256(canonicalJson(environment));
      const requestHash = sha256(canonicalJson({ request, environment, profileHash }));
      const prefix = 'horae-' + requestHash.slice(0, 40);
      const descriptor = PreparedExecutionSchema.parse({
        version: 1,
        request,
        environment,
        profileHash,
        requestHash,
        inputEntries,
        inputManifestHash: '5'.repeat(64),
        inputArchiveHash: artifacts.put(
          createInputArchive(inputEntries, (hash) => artifacts.read(hash)),
        ).hash,
        containerName: prefix + '-job',
        stagingContainerName: prefix + '-stage',
        volumeName: prefix + '-input',
      });
      const named = { ...descriptor, environment };
      previous = runtime();
      expect((await previous.probe(environment)).status).toBe('AVAILABLE');
      const prepared = await previous.prepare(named);
      expect(prepared.status).toBe('PREPARED');
      expect((await previous.start(named, prepared.handle)).state).toBe('RUNNING');
      await previous.close();
      restarted = runtime();
      expect(await restarted.inspect(named, prepared.handle)).toMatchObject({
        state: 'RUNNING',
        handle: prepared.handle,
      });
      expect(await restarted.cancel(named, prepared.handle)).toMatchObject({
        state: 'EXITED',
        exitCode: 137,
      });
      const collected = await restarted.collect(named, prepared.handle);
      expect(collected).toMatchObject({
        status: 'COLLECTED',
        output: { stdoutHash: sha256(output), completeness: 'OUTPUTS_VERIFIED' },
      });
      const manifest = JSON.parse(
        artifacts.read(collected.output!.artifactManifestHash!).toString('utf8'),
      );
      expect(manifest).toMatchObject({
        entries: [{ path: 'out.txt', artifactHash: sha256(exported) }],
      });
      expect((await restarted.cleanup(named, prepared.handle)).status).toBe('CLEANED');
      expect((await restarted.cleanup(named, prepared.handle)).status).toBe('CLEANED');
      expect(grants).toHaveLength(1);
      expect({ preparations, starts, deletions }).toEqual({
        preparations: 1,
        starts: 1,
        deletions: 1,
      });
    } finally {
      await restarted?.close();
      await previous?.close();
      artifacts.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);
