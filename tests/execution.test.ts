import { IntegrationAuthority } from '../packages/kernel/src/integration-state.js';
import { evaluateTrial } from '../packages/kernel/src/evaluation-grading.js';
import type { EvaluationTrialReceipt } from '../packages/kernel/src/evaluation-trials.js';
import { openStore } from '../packages/storage/src/index.js';
import type { Task } from '../packages/contracts/src/index.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import {
  CONTROL_HASH,
  collectArtifactStream,
  verifyExecutionArtifacts,
} from '../packages/execution/src/artifact-profile.js';
import type { ExecutionEnvironment } from '../packages/contracts/src/execution.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  EXECUTION_ENVIRONMENT,
  ExecutionRequestSchema,
  EXECUTION_LIMITS,
} from '../packages/contracts/src/execution.js';
import {
  ProjectManifestSchema,
  ProjectSnapshotSummarySchema,
} from '../packages/contracts/src/project.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { createWorkspaceRevision } from '../packages/workspaces/src/index.js';
import {
  DockerExecutionBackend,
  prepareExecution,
  demultiplexLogs,
} from '../packages/execution/src/index.js';
import { createInputArchive, verifyInputArchive } from '../packages/execution/src/archive.js';
import {
  EXECUTION_SECCOMP_JSON,
  EXECUTION_MASKED_PATHS,
  FORBIDDEN_TRACE_SYSCALLS,
} from '../packages/execution/src/seccomp.js';
import { DOCKER_DEFAULT_SECCOMP_PROFILE } from '../packages/execution/src/vendor/docker-default-seccomp.js';
import type {
  EngineTransport,
  EngineRequest,
  EngineResponse,
} from '../packages/execution/src/transport.js';

const roots: string[] = [];
function fixture(
  files: Record<string, string> = {
    'package.json': '{"scripts":{"test":"node test.js"}}',
    'test.js': 'console.log("ok")',
  },
) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'horae-execution-'));
  roots.push(dataDir);
  const artifacts = new ArtifactStore(dataDir);
  const entries = Object.entries(files)
    .map(([path, content]) => ({
      path,
      artifactHash: artifacts.put(content).hash,
      size: Buffer.byteLength(content),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest = ProjectManifestSchema.parse({
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt: '2026-10-31T00:00:00.000Z',
    consistency: 'per-file-capture',
    entries,
    totalBytes: entries.reduce((n, e) => n + e.size, 0),
    excludedCount: 0,
    partial: false,
    exclusions: [],
  });
  const summary = ProjectSnapshotSummarySchema.parse({
    id: 'input',
    label: 'fixture',
    manifestHash: artifacts.put(canonicalJson(manifest)).hash,
    createdAt: manifest.createdAt,
    fileCount: entries.length,
    totalBytes: manifest.totalBytes,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  });
  const workspace = createWorkspaceRevision(dataDir, 'workspace', summary);
  const request = ExecutionRequestSchema.parse({
    jobId: 'job-1',
    taskId: 'task-1',
    operationId: 'operation-1',
    workspaceRevisionHash: workspace.revisionHash,
    argv: ['/usr/local/bin/node', 'test.js'],
    timeoutMs: 10000,
    outputLimitBytes: 1024,
  });
  return { dataDir, artifacts, entries, request, prepared: prepareExecution(dataDir, request) };
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function checksum(b: Buffer, offset = 0) {
  b.fill(32, offset + 148, offset + 156);
  const sum = b
    .subarray(offset, offset + 512)
    .reduce((n, v) => n + v, 0)
    .toString(8)
    .padStart(6, '0');
  b.write(`${sum}\0 `, offset + 148, 8, 'ascii');
}
function readback(input: Buffer): Buffer {
  const b = Buffer.from(input);
  for (let offset = 0; offset < b.length - 1024;) {
    const name = b
      .subarray(offset, offset + 100)
      .toString('utf8')
      .split('\0')[0]!;
    const size = parseInt(
      b
        .subarray(offset + 124, offset + 136)
        .toString('ascii')
        .replace(/\0/g, '')
        .trim(),
      8,
    );
    b.fill(0, offset, offset + 100);
    b.write(name === '.' ? 'input/' : `input/${name}`, offset, 100, 'utf8');
    checksum(b, offset);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return b;
}
function frame(text: string, stream = 1): Buffer {
  const b = Buffer.from(text),
    h = Buffer.alloc(8);
  h[0] = stream;
  h.writeUInt32BE(b.length, 4);
  return Buffer.concat([h, b]);
}

class FakeEngine implements EngineTransport {
  environment: ExecutionEnvironment = EXECUTION_ENVIRONMENT;
  execs = new Map<string, any>();
  exportWire = Buffer.alloc(0);
  lostExecStart = false;
  calls: EngineRequest[] = [];
  containers = new Map<string, any>();
  volumes = new Map<string, any>();
  archive = Buffer.alloc(0);
  logs = Buffer.concat([frame('ok\n'), frame('warning\n', 2)]);
  nextId = 1;
  lostStart = false;
  lostCreate = false;
  missingImage = false;
  reportedImageId: string | null = null;
  unavailable = false;
  mutateInspect: ((c: any) => void) | null = null;
  async request(r: EngineRequest): Promise<EngineResponse> {
    this.calls.push(r);
    if (this.unavailable) throw new Error('socket absent');
    const path = r.path.replace('/v1.51', ''),
      parsed = new URL(`http://fixture${path}`),
      body = r.body
        ? JSON.parse(r.contentType === 'application/x-tar' ? 'null' : r.body.toString('utf8'))
        : null;
    const respond = (value: unknown, status = 200): EngineResponse => ({
      status,
      body:
        value === null
          ? Buffer.alloc(0)
          : Buffer.isBuffer(value)
            ? value
            : Buffer.from(JSON.stringify(value)),
      truncated: false,
    });
    if (path === '/version')
      return respond({ Version: '28.3.1', ApiVersion: '1.51', MinAPIVersion: '1.40', Os: 'linux' });
    if (path === '/info')
      return respond({
        OSType: 'linux',
        MemoryLimit: true,
        SwapLimit: true,
        PidsLimit: true,
        CpuCfsQuota: true,
        SecurityOptions: ['name=seccomp,profile=builtin'],
      });
    if (path.startsWith('/images/'))
      return this.missingImage
        ? respond({}, 404)
        : respond({
            Id: this.reportedImageId ?? this.environment.imageId,
            Os: 'linux',
            Architecture: 'amd64',
            Config: { Volumes: null, Labels: { 'io.horae.control': CONTROL_HASH } },
          });
    if (path === '/volumes/create') {
      this.volumes.set(body.Name, { ...body, Options: body.DriverOpts });
      return respond(body, 201);
    }
    if (path.startsWith('/volumes/')) {
      const name = parsed.pathname.split('/')[2]!,
        volume = this.volumes.get(name);
      if (!volume) return respond({}, 404);
      if (r.method === 'DELETE') {
        this.volumes.delete(name);
        return respond(null, 204);
      }
      return respond(volume);
    }
    if (parsed.pathname === '/containers/create') {
      const id = (this.nextId++).toString(16).padStart(64, '0'),
        name = parsed.searchParams.get('name')!;
      const config = { ...body };
      delete config.HostConfig;
      if (name.endsWith('-stage')) config.Cmd = null; // Engine may normalize empty arrays.
      const c = {
        Id: id,
        Name: `/${name}`,
        Image: this.reportedImageId ?? this.environment.imageId,
        Config: config,
        HostConfig: body.HostConfig,
        Mounts: [
          {
            Type: 'volume',
            Name: body.HostConfig.Mounts[0].Source,
            Destination: '/input',
            RW: !body.HostConfig.Mounts[0].ReadOnly,
          },
        ],
        State: {
          Status: 'created',
          Running: false,
          ExitCode: 0,
          OOMKilled: false,
          StartedAt: '0001-01-01T00:00:00Z',
          FinishedAt: '0001-01-01T00:00:00Z',
        },
      };
      this.containers.set(id, c);
      if (this.lostCreate && name.endsWith('-job')) throw new Error('lost create response');
      return respond({ Id: id, Warnings: [] }, 201);
    }
    const execMatch = parsed.pathname.match(/^\/exec\/([^/]+)\/(json|start)$/);
    if (execMatch) {
      const exec = this.execs.get(execMatch[1]!);
      if (!exec) return respond({}, 404);
      if (execMatch[2] === 'json') return respond(exec);
      if (body.Detach) {
        exec.Running = true;
        if (this.lostExecStart) throw new Error('Lost exec START response');
        return respond(null);
      }
      exec.Running = false;
      exec.ExitCode = 0;
      if (exec.ProcessConfig.arguments.includes('quiesce'))
        for (const e of this.execs.values())
          if (e.Running) {
            e.Running = false;
            e.ExitCode = 137;
          }
      return respond(
        exec.ProcessConfig.arguments.includes('collect')
          ? frame(this.exportWire.toString('utf8'))
          : Buffer.alloc(0),
      );
    }
    const match = parsed.pathname.match(/^\/containers\/([^/]+)(?:\/(.*))?$/);
    if (match) {
      const c = [...this.containers.values()].find(
        (c) => c.Id === match[1] || c.Name === `/${match[1]}`,
      );
      if (!c) return respond({}, 404);
      const action = match[2];
      if (action === 'json') {
        const copy = structuredClone(c);
        this.mutateInspect?.(copy);
        return respond(copy);
      }
      if (action === 'exec') {
        const Id = (this.nextId++).toString(16).padStart(64, '0');
        this.execs.set(Id, {
          ID: Id,
          ContainerID: c.Id,
          Running: false,
          ExitCode: null,
          OpenStdin: body.AttachStdin,
          ProcessConfig: {
            entrypoint: body.Cmd[0],
            arguments: body.Cmd.slice(1),
            user: body.User,
            privileged: body.Privileged,
            tty: body.Tty,
          },
        });
        return respond({ Id }, 201);
      }
      if (action === 'archive') {
        if (r.method === 'PUT') {
          this.archive = readback(r.body!);
          return respond(null);
        }
        return respond(this.archive);
      }
      if (action === 'start') {
        c.State.Status = 'running';
        c.State.Running = true;
        c.State.StartedAt = '2026-10-31T01:00:00Z';
        if (this.lostStart) throw new Error('lost start response');
        return respond(null, 204);
      }
      if (action === 'kill') {
        c.State.Status = 'exited';
        c.State.Running = false;
        c.State.ExitCode = 137;
        c.State.FinishedAt = '2026-10-31T01:00:01Z';
        return respond(null, 204);
      }
      if (action === 'logs') return respond(this.logs);
      if (r.method === 'DELETE') {
        if (c.State.Running) return respond({}, 409);
        this.containers.delete(c.Id);
        return respond(null, 204);
      }
    }
    throw new Error(`Unexpected fake engine request ${r.method} ${r.path}`);
  }
}

describe('immutable input archive', () => {
  it('round trips UTF-8 and long PAX paths, without host extraction', () => {
    const f = fixture({ [`${'段落'.repeat(30)}/长名字.ts`]: '科研 ✓\n', 'empty.txt': '' });
    const tar = createInputArchive(f.entries, (h) => f.artifacts.read(h));
    expect(() => verifyInputArchive(tar, f.entries, '.')).not.toThrow();
    expect(f.prepared.inputArchiveHash).toBe(
      prepareExecution(f.dataDir, f.request).inputArchiveHash,
    );
  });
  it('rejects byte tampering, missing files and symlinks', () => {
    const f = fixture({ 'a.txt': 'hello' }),
      original = createInputArchive(f.entries, (h) => f.artifacts.read(h));
    const modified = Buffer.from(original);
    modified[1024] = 33;
    expect(() => verifyInputArchive(modified, f.entries, '.')).toThrow('INPUT_CONTENT_MISMATCH');
    const link = Buffer.from(original);
    link[512 + 156] = 50;
    checksum(link, 512);
    expect(() => verifyInputArchive(link, f.entries, '.')).toThrow('UNSAFE_TAR_ENTRY');
    expect(() => verifyInputArchive(Buffer.alloc(1024), f.entries, '.')).toThrow(
      'MISSING_INPUT_FILE',
    );
  });
  it('rejects traversal and unexpected files without touching filesystem', () => {
    const f = fixture({ 'a.txt': 'hello' }),
      tar = createInputArchive(f.entries, (h) => f.artifacts.read(h));
    for (const path of ['../outside', '/absolute', 'b.txt']) {
      const b = Buffer.from(tar);
      b.fill(0, 512, 612);
      b.write(path, 512, 100);
      checksum(b, 512);
      expect(() => verifyInputArchive(b, f.entries, '.')).toThrow();
    }
  });
  it('rejects command injection into the descriptor authority', () => {
    const f = fixture();
    expect(
      ExecutionRequestSchema.safeParse({ ...f.request, socketPath: 'tcp://attacker' }).success,
    ).toBe(false);
    expect(
      ExecutionRequestSchema.safeParse({ ...f.request, timeoutMs: EXECUTION_LIMITS.timeoutMs + 1 })
        .success,
    ).toBe(false);
    expect(ExecutionRequestSchema.safeParse({ ...f.request, argv: ['bad\0arg'] }).success).toBe(
      false,
    );
    expect(() =>
      prepareExecution(f.dataDir, { ...f.request, cwdRelative: '../outside' }),
    ).toThrow();
  });
});

describe('Docker execution protocol', () => {
  it('subtracts tracing from a pinned default-deny policy and strictly verifies PID 1 masks', async () => {
    const policy = JSON.parse(EXECUTION_SECCOMP_JSON);
    expect(policy.defaultAction).toBe('SCMP_ACT_ERRNO');
    for (const rule of policy.syscalls)
      expect(rule.names.some((name: string) => FORBIDDEN_TRACE_SYSCALLS.includes(name))).toBe(
        false,
      );
    const vendored = JSON.parse(
      fs.readFileSync('packages/execution/src/vendor/docker-default-seccomp.json', 'utf8'),
    );
    expect(canonicalJson(vendored)).toBe(canonicalJson(DOCKER_DEFAULT_SECCOMP_PROFILE));
    const f = fixture(),
      engine = new FakeEngine(),
      backend = new DockerExecutionBackend(f.dataDir, engine);
    const prepared = await backend.prepare(f.prepared);
    expect(prepared.status).toBe('PREPARED');
    const job = [...engine.containers.values()].find((c) => c.Name.endsWith('-job'))!;
    expect(job.HostConfig.SecurityOpt).toContain(`seccomp=${EXECUTION_SECCOMP_JSON}`);
    expect(job.HostConfig.MaskedPaths).toEqual(EXECUTION_MASKED_PATHS);
    expect(job.HostConfig.MaskedPaths).toContain('/proc/1');
    engine.mutateInspect = (c) => {
      c.HostConfig.MaskedPaths = c.HostConfig.MaskedPaths.filter((p: string) => p !== '/proc/1');
    };
    expect((await backend.start(f.prepared, prepared.handle)).state).toBe('UNKNOWN');
    expect(engine.calls.some((c) => c.path.endsWith('/start'))).toBe(false);
  });
  it('still inspects, stops and cleans exact owned jobs after local source corruption, but cannot start', async () => {
    for (const started of [false, true]) {
      const f = fixture(),
        engine = new FakeEngine(),
        backend = new DockerExecutionBackend(f.dataDir, engine);
      const prepared = await backend.prepare(f.prepared);
      if (started) await backend.start(f.prepared, prepared.handle);
      fs.writeFileSync(f.artifacts.pathFor(f.request.workspaceRevisionHash), 'corrupt');
      expect((await backend.start(f.prepared, prepared.handle)).state).toBe('UNKNOWN');
      expect((await backend.inspect(f.prepared, prepared.handle)).state).toBe(
        started ? 'RUNNING' : 'CREATED',
      );
      expect((await backend.cancel(f.prepared, prepared.handle)).state).toBe(
        started ? 'EXITED' : 'CREATED',
      );
      expect((await backend.cleanup(f.prepared, prepared.handle)).status).toBe('CLEANED');
      expect(engine.calls.filter((c) => c.path.endsWith('/start'))).toHaveLength(started ? 1 : 0);
    }
  });
  it('reports missing backend/image without pulling, creating, or executing anything', async () => {
    const f = fixture(),
      engine = new FakeEngine(),
      backend = new DockerExecutionBackend(f.dataDir, engine);
    engine.unavailable = true;
    expect((await backend.probe()).reasonCode).toBe('ENGINE_UNREACHABLE');
    expect((await backend.prepare(f.prepared)).status).toBe('ENVIRONMENT_UNAVAILABLE');
    engine.unavailable = false;
    engine.missingImage = true;
    expect((await backend.probe()).reasonCode).toBe('IMAGE_MISSING');
    expect(engine.calls.every((c) => c.method === 'GET')).toBe(true);
  });
  it('verifies the pinned OCI manifest ID on the containerd image store', async () => {
    const f = fixture(),
      engine = new FakeEngine(),
      backend = new DockerExecutionBackend(f.dataDir, engine);
    engine.reportedImageId = 'sha256:' + 'a'.repeat(64);
    expect((await backend.probe()).reasonCode).toBe('IMAGE_MISMATCH');
    expect(engine.calls.every((call) => call.method === 'GET')).toBe(true);

    engine.reportedImageId = f.prepared.environment.imageDigest.split('@')[1]!;
    expect((await backend.probe()).status).toBe('AVAILABLE');
    const prepared = await backend.prepare(f.prepared);
    expect(prepared.status).toBe('PREPARED');
    expect((await backend.start(f.prepared, prepared.handle!)).state).toBe('RUNNING');
  });
  it('materializes and verifies before start, isolates readonly inputs, enforces bounded writable tmpfs', async () => {
    const f = fixture(),
      engine = new FakeEngine(),
      backend = new DockerExecutionBackend(f.dataDir, engine);
    const prepared = await backend.prepare(f.prepared);
    expect(prepared.status).toBe('PREPARED');
    expect(prepared.handle).not.toBeNull();
    expect(engine.calls.some((c) => c.path.endsWith('/start'))).toBe(false);
    const creates = engine.calls
      .filter((c) => c.method === 'POST' && c.path.includes('/containers/create'))
      .map((c) => JSON.parse(c.body!.toString()));
    expect(creates).toHaveLength(2);
    expect(creates[0].Entrypoint).toEqual(['/usr/bin/false']);
    expect(creates[1].HostConfig).toMatchObject({
      ReadonlyRootfs: true,
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      Memory: 1073741824,
      MemorySwap: 1073741824,
      PidsLimit: 128,
      NanoCpus: 2000000000,
    });
    expect(creates[1].HostConfig.Mounts).toEqual([
      {
        Type: 'volume',
        Source: f.prepared.volumeName,
        Target: '/input',
        ReadOnly: true,
        VolumeOptions: { NoCopy: true },
      },
    ]);
    expect(creates[1].HostConfig.Tmpfs['/work']).toContain('size=268435456');
    expect(creates[1].HostConfig.Binds).toEqual([]);
    expect(creates[1].Env.some((v: string) => /KEY|TOKEN|SECRET/.test(v))).toBe(false);
    expect(creates[1].Entrypoint).toEqual(['/usr/bin/timeout']);
    expect((await backend.start(f.prepared, prepared.handle)).state).toBe('RUNNING');
    expect((await backend.start(f.prepared, prepared.handle)).state).toBe('UNKNOWN');
    expect(engine.calls.filter((c) => c.path.endsWith('/start'))).toHaveLength(1);
  });
  it('queries original identity after lost start response, never repeats the start effect', async () => {
    const f = fixture(),
      engine = new FakeEngine(),
      backend = new DockerExecutionBackend(f.dataDir, engine);
    const prepared = await backend.prepare(f.prepared);
    engine.lostStart = true;
    expect((await backend.start(f.prepared, prepared.handle)).state).toBe('UNKNOWN');
    const recovered = await new DockerExecutionBackend(f.dataDir, engine).inspect(
      f.prepared,
      prepared.handle,
    );
    expect(recovered.state).toBe('RUNNING');
    expect(recovered.handle).toEqual(prepared.handle);
    expect(engine.calls.filter((c) => c.path.endsWith('/start'))).toHaveLength(1);
  });
  it('finds partial prepare identities and cleans only its labelled resources', async () => {
    const f = fixture(),
      engine = new FakeEngine(),
      backend = new DockerExecutionBackend(f.dataDir, engine);
    engine.lostCreate = true;
    expect((await backend.prepare(f.prepared)).status).toBe('UNKNOWN');
    expect((await backend.inspect(f.prepared)).state).toBe('CREATED');
    expect((await backend.cleanup(f.prepared)).status).toBe('CLEANED');
    expect(engine.containers.size).toBe(0);
    expect(engine.volumes.size).toBe(0);
    expect((await backend.cleanup(f.prepared)).status).toBe('CLEANED');
    expect(engine.calls.some((c) => c.path.includes('/prune') || c.path.includes('force=1'))).toBe(
      false,
    );
  });
  it('fails closed on mismatched labels, mounts, resource bounds or tmpfs authority', async () => {
    for (const mutate of [
      (c: any) => {
        c.Config.Labels['io.horae.request'] = '0'.repeat(64);
      },
      (c: any) => {
        c.Mounts.push({ Type: 'bind', Name: 'host', Destination: '/host', RW: true });
      },
      (c: any) => {
        c.HostConfig.Memory = 0;
      },
      (c: any) => {
        c.HostConfig.Tmpfs['/extra'] = 'rw,size=1g';
      },
    ]) {
      const f = fixture(),
        engine = new FakeEngine(),
        backend = new DockerExecutionBackend(f.dataDir, engine);
      const prepared = await backend.prepare(f.prepared);
      engine.mutateInspect = mutate;
      expect((await backend.start(f.prepared, prepared.handle)).state).toBe('UNKNOWN');
      expect((await backend.cleanup(f.prepared, prepared.handle)).status).toBe('UNKNOWN');
      expect(engine.calls.some((c) => c.path.endsWith('/start') || c.method === 'DELETE')).toBe(
        false,
      );
    }
  });
  it('rechecks readback at start and does not execute changed input', async () => {
    const f = fixture(),
      engine = new FakeEngine(),
      backend = new DockerExecutionBackend(f.dataDir, engine);
    const prepared = await backend.prepare(f.prepared);
    engine.archive[1024] = 33;
    expect((await backend.start(f.prepared, prepared.handle)).state).toBe('UNKNOWN');
    expect(engine.calls.some((c) => c.path.endsWith('/start'))).toBe(false);
  });
  it('confirms stop before collection/cleanup; exit and bounded raw logs are not acceptance', async () => {
    const f = fixture(),
      engine = new FakeEngine(),
      backend = new DockerExecutionBackend(f.dataDir, engine);
    const prepared = await backend.prepare(f.prepared);
    await backend.start(f.prepared, prepared.handle);
    expect((await backend.cleanup(f.prepared, prepared.handle)).status).toBe('ERROR');
    expect((await backend.collect(f.prepared, prepared.handle)).status).toBe('UNKNOWN');
    expect((await backend.cancel(f.prepared, prepared.handle)).state).toBe('EXITED');
    const result = await backend.collect(f.prepared, prepared.handle);
    expect(result.status).toBe('COLLECTED');
    expect(result.output?.completeness).toBe('NOT_PROVEN');
    expect(f.artifacts.read(result.output!.stdoutHash).toString()).toBe('ok\n');
    expect(f.artifacts.read(result.output!.stderrHash).toString()).toBe('warning\n');
    expect(result.output?.observation.exitCode).toBe(137);
    expect((await backend.cleanup(f.prepared, prepared.handle)).status).toBe('CLEANED');
    expect((await backend.inspect(f.prepared, prepared.handle)).state).toBe('MISSING');
  });
  it('rejects descriptor edits before daemon effects', async () => {
    const f = fixture(),
      engine = new FakeEngine(),
      backend = new DockerExecutionBackend(f.dataDir, engine);
    const changed = {
      ...f.prepared,
      request: { ...f.prepared.request, argv: ['sh', '-c', 'changed'] },
    };
    expect((await backend.prepare(changed)).status).toBe('ERROR');
    expect(engine.calls).toHaveLength(0);
  });
});

describe('bounded raw Docker log frames', () => {
  it('retains exact bytes with a shared stdout/stderr cap and signals truncation', () => {
    const result = demultiplexLogs(Buffer.concat([frame('abcdefgh'), frame('xyz', 2)]), 10);
    expect(result.stdout.toString()).toBe('abcdefgh');
    expect(result.stderr.toString()).toBe('xy');
    expect(result.truncated).toBe(true);
  });
  it('rejects malformed frames while marking an intentionally cut frame incomplete', () => {
    expect(() => demultiplexLogs(frame('abc', 3), 10)).toThrow('INVALID_LOG_FRAME');
    const cut = frame('hello').subarray(0, 10);
    expect(() => demultiplexLogs(cut, 10)).toThrow('INVALID_LOG_FRAME');
    expect(demultiplexLogs(cut, 10, true)).toMatchObject({
      truncated: true,
      stdout: Buffer.from('he'),
    });
  });
});

function artifactFixture() {
  const f = fixture();
  const environment: ExecutionEnvironment = {
    id: 'node-offline-artifacts-v2',
    revision: 1,
    profile: 'node-offline-artifacts-v2',
    imageId: 'sha256:' + 'c'.repeat(64),
    imageDigest: 'sha256:' + 'c'.repeat(64),
    controlHash: CONTROL_HASH,
    baseImages: [
      'library/node@sha256:' + 'd'.repeat(64),
      'library/python@sha256:' + 'e'.repeat(64),
    ],
  };
  fs.writeFileSync(
    join(f.dataDir, 'execution-environments.json'),
    JSON.stringify({ version: 1, environments: [environment] }),
  );
  const engine = new FakeEngine();
  engine.environment = environment;
  const prepared = prepareExecution(f.dataDir, f.request, environment),
    backend = new DockerExecutionBackend(f.dataDir, engine);
  const row = (kind: string, content: string, more: object) => {
    const bytes = Buffer.from(content);
    return {
      kind,
      ...more,
      size: bytes.length,
      hash: createHash('sha256').update(bytes).digest('hex'),
      data: bytes.toString('base64'),
    };
  };
  engine.exportWire = Buffer.from(
    [
      row('log', '42\n', { stream: 'stdout', truncated: false }),
      row('log', '', { stream: 'stderr', truncated: false }),
      row('file', '{"value":42}', { path: 'result.json' }),
      { kind: 'end', totalBytes: 12 },
    ]
      .map((v) => JSON.stringify(v))
      .join('\n') + '\n',
  );
  return { ...f, prepared, engine, backend };
}
describe('artifact execution lifecycle', () => {
  it('records an unstarted exec identity before the unique user START and verifies immutable exports', async () => {
    const f = artifactFixture(),
      ready = await f.backend.prepare(f.prepared);
    expect(ready.status).toBe('PREPARED');
    expect(ready.handle?.userExecId).toBeTruthy();
    const exec = f.engine.execs.get(ready.handle!.userExecId!);
    expect(exec.ExitCode).toBeNull();
    expect(exec.Running).toBe(false);
    expect(f.engine.containers.get(ready.handle!.containerId).Config.User).toBe('1001:1001');
    expect((await f.backend.start(f.prepared, ready.handle)).state).toBe('RUNNING');
    exec.Running = false;
    exec.ExitCode = 0;
    const result = await f.backend.collect(f.prepared, ready.handle);
    expect(result.status).toBe('COLLECTED');
    expect(result.output?.completeness).toBe('OUTPUTS_VERIFIED');
    const manifest = verifyExecutionArtifacts(
      f.artifacts,
      result.output!.artifactManifestHash!,
      f.prepared,
      { ...ready.handle!, exitCode: 0 },
    );
    expect(manifest.entries.map((e) => e.path)).toEqual(['result.json']);
    expect((await f.backend.cleanup(f.prepared, ready.handle)).status).toBe('CLEANED');
    expect(f.engine.containers.size).toBe(0);
  });
  it('reconciles a lost user start by original exec ID and never creates or starts a replacement', async () => {
    const f = artifactFixture(),
      ready = await f.backend.prepare(f.prepared);
    f.engine.lostExecStart = true;
    expect((await f.backend.start(f.prepared, ready.handle)).state).toBe('UNKNOWN');
    expect((await f.backend.inspect(f.prepared, ready.handle)).state).toBe('RUNNING');
    expect((await f.backend.start(f.prepared, ready.handle)).state).toBe('UNKNOWN');
    const starts = f.engine.calls.filter((c) =>
      c.path.endsWith(`/exec/${ready.handle!.userExecId}/start`),
    );
    expect(starts).toHaveLength(1);
    f.engine.execs.get(ready.handle!.userExecId!).ContainerID = 'f'.repeat(64);
    expect((await f.backend.inspect(f.prepared, ready.handle)).state).toBe('UNKNOWN');
  });
  it('rejects escaped paths, changed hashes, duplicate outputs and incomplete export streams', () => {
    const f = artifactFixture(),
      identity = { containerId: 'a'.repeat(64), userExecId: 'b'.repeat(64), exitCode: 0 };
    const rows = f.engine.exportWire
      .toString('utf8')
      .trim()
      .split('\n')
      .map((v) => JSON.parse(v));
    for (const path of ['../outside', '/etc/passwd', 'symlink/../file']) {
      const modified = structuredClone(rows);
      modified[2].path = path;
      expect(() =>
        collectArtifactStream(
          f.dataDir,
          f.prepared,
          identity,
          Buffer.from(modified.map((v) => JSON.stringify(v)).join('\n') + '\n'),
        ),
      ).toThrow();
    }
    expect(() =>
      collectArtifactStream(f.dataDir, f.prepared, identity, f.engine.exportWire.subarray(0, -1)),
    ).toThrow('OUTPUT_INCOMPLETE');
    const bad = structuredClone(rows);
    bad[2].hash = '0'.repeat(64);
    expect(() =>
      collectArtifactStream(
        f.dataDir,
        f.prepared,
        identity,
        Buffer.from(bad.map((v) => JSON.stringify(v)).join('\n') + '\n'),
      ),
    ).toThrow('OUTPUT_HASH_MISMATCH');
    rows.splice(3, 0, rows[2]);
    expect(() =>
      collectArtifactStream(
        f.dataDir,
        f.prepared,
        identity,
        Buffer.from(rows.map((v) => JSON.stringify(v)).join('\n') + '\n'),
      ),
    ).toThrow('OUTPUT_DUPLICATE_PATH');
  });
  it('records incomplete evidence when keeper is lost instead of treating missing tmpfs as empty results', async () => {
    const f = artifactFixture(),
      ready = await f.backend.prepare(f.prepared);
    await f.backend.start(f.prepared, ready.handle);
    const exec = f.engine.execs.get(ready.handle!.userExecId!);
    exec.Running = false;
    exec.ExitCode = 0;
    f.engine.containers.get(ready.handle!.containerId).State.Running = false;
    const result = await f.backend.collect(f.prepared, ready.handle);
    expect(result.status).toBe('ERROR');
    expect(result.reason).toContain('OUTPUT_INCOMPLETE');
  });
});

it('requires a new execution of the exact assembled contents and revalidates retained output originals', () => {
  const f = artifactFixture(),
    store = openStore(f.dataDir),
    integration = new IntegrationAuthority(store, f.artifacts),
    task = {
      id: f.request.taskId,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
    } as Task;
  try {
    const identity = {
      containerId: 'a'.repeat(64),
      stagingContainerId: 'b'.repeat(64),
      userExecId: 'c'.repeat(64),
      requestHash: f.prepared.requestHash,
    };
    const output = collectArtifactStream(
      f.dataDir,
      f.prepared,
      { containerId: identity.containerId, userExecId: identity.userExecId, exitCode: 0 },
      f.engine.exportWire,
    );
    const job = {
      id: 'job',
      taskId: task.id,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      descriptor: f.prepared,
      state: 'CLEANED',
      outcome: 'EXITED',
      observation: { exitCode: 0 },
      handle: identity,
      output,
      resultArtifactHash: f.artifacts.put('execution receipt').hash,
    };
    store.putRecord('execution-job', 'job', job);
    store.appendEvent({ taskId: task.id, type: 'ExecutionAdmitted', payload: { jobId: 'job' } });
    integration.assembled(task, 'worker', 'f'.repeat(64), f.request.workspaceRevisionHash);
    expect(integration.check(task, f.request.workspaceRevisionHash)?.status).toBe('REQUIRED');
    store.appendEvent({ taskId: task.id, type: 'ExecutionAdmitted', payload: { jobId: 'job' } });
    expect(integration.check(task, f.request.workspaceRevisionHash)?.status).toBe('PASS');
    store.putRecord('user-execution-grant', task.id, {
      state: 'ACTIVE',
      environment: f.prepared.environment,
    });
    expect(integration.required(task, f.request.workspaceRevisionHash)).toBe(false);
    const manifest = JSON.parse(f.artifacts.read(output.artifactManifestHash).toString('utf8'));
    const exported = manifest.entries[0],
      original = f.artifacts.read(exported.artifactHash);
    fs.writeFileSync(f.artifacts.pathFor(exported.artifactHash), 'corrupt');
    expect(integration.check(task, f.request.workspaceRevisionHash)?.status).toBe('INCONCLUSIVE');
    expect(integration.required(task, f.request.workspaceRevisionHash)).toBe(true);
    fs.writeFileSync(f.artifacts.pathFor(exported.artifactHash), original);
    integration.assembled(task, 'worker-2', 'e'.repeat(64), f.request.workspaceRevisionHash);
    expect(integration.check(task, f.request.workspaceRevisionHash)?.status).toBe('REQUIRED');
  } finally {
    store.close();
  }
});

it('grades actual pinned execution artifacts: exit zero with wrong output fails and alternative valid output passes', () => {
  const f = artifactFixture(),
    store = openStore(f.dataDir);
  try {
    const identity = {
      containerId: 'a'.repeat(64),
      stagingContainerId: 'b'.repeat(64),
      userExecId: 'c'.repeat(64),
      requestHash: f.prepared.requestHash,
    };
    const output = collectArtifactStream(
      f.dataDir,
      f.prepared,
      { containerId: identity.containerId, userExecId: identity.userExecId, exitCode: 0 },
      f.engine.exportWire,
    );
    const manifest = JSON.parse(f.artifacts.read(output.artifactManifestHash).toString('utf8'));
    const entry = manifest.entries[0],
      checker = f.prepared.inputEntries[0]!;
    const expectedHash = f.artifacts.put(canonicalJson({ value: 42 })).hash;
    const outputHash = f.artifacts.put(
      canonicalJson({ kind: 'candidate', message: 'A valid alternative implementation' }),
    ).hash;
    const task = {
      id: f.request.taskId,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
    };
    store.putRecord('task', task.id, task);
    store.putRecord('candidate-version', 'selected', {
      id: 'selected',
      taskId: task.id,
      scopeId: null,
      artifactHash: outputHash,
      workspaceRevisionHash: f.request.workspaceRevisionHash,
    });
    store.putRecord('execution-job', 'job', {
      id: 'job',
      taskId: task.id,
      workspaceRevisionHash: f.request.workspaceRevisionHash,
      descriptor: f.prepared,
      state: 'CLEANED',
      observation: { exitCode: 0 },
      handle: identity,
      output,
    });
    const receipt = {
      trial: { taskId: task.id },
      selectedCandidateId: 'selected',
      outputHash,
      executionJobs: ['job'],
    } as EvaluationTrialReceipt;
    const spec = {
      kind: 'CODE_BEHAVIOR',
      argv: f.request.argv,
      expectedExitCode: 0,
      expectedArtifacts: [{ path: entry.path, artifactHash: entry.artifactHash }],
      checker: { path: checker.path, artifactHash: checker.artifactHash },
    };
    const grade = (s: unknown) =>
      evaluateTrial(store, f.artifacts, expectedHash, receipt, {
        id: 'behavior',
        family: 'behavior',
        architecture: 'SINGLE',
        split: 'CONFIRMATION',
        promptHash: expectedHash,
        expectedHash,
        critical: true,
        graderSpecHash: f.artifacts.put(canonicalJson(s)).hash,
      });
    expect(grade(spec).status).toBe('PASS');
    expect(
      grade({
        ...spec,
        expectedArtifacts: [
          { path: entry.path, artifactHash: f.artifacts.put('wrong numeric result').hash },
        ],
      }).status,
    ).toBe('FAIL');
    expect(
      grade({
        ...spec,
        checker: { ...spec.checker, artifactHash: f.artifacts.put('changed verifier').hash },
      }).status,
    ).toBe('FAIL');
    expect(
      grade({
        kind: 'WORKSPACE_STATE',
        entries: [{ path: 'forbidden.txt', artifactHash: null }],
        exactPaths: false,
      }).status,
    ).toBe('PASS');
    expect(
      grade({
        kind: 'WORKSPACE_STATE',
        entries: [{ path: checker.path, artifactHash: null }],
        exactPaths: false,
      }).status,
    ).toBe('FAIL');
  } finally {
    store.close();
  }
});
