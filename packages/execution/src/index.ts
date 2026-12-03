import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  EXECUTION_ENVIRONMENT,
  EXECUTION_LIMITS,
  EXECUTION_PROFILE,
  ExecutionRequestSchema,
  PreparedExecutionSchema,
  DockerPreparedExecutionSchema,
  DockerExecutionEnvironmentSchema,
  ExecutionHandleSchema,
  ExecutionProbeSchema,
  ExecutionObservationSchema,
  ExecutionOutputSchema,
  type ExecutionEnvironment,
  ExecutionEnvironmentSchema,
  type ExecutionRequest,
  type PreparedExecution,
  type DockerPreparedExecution,
  type ExecutionHandle,
  type ExecutionProbe,
  type ExecutionObservation,
  type ExecutionPrepareResult,
  type ExecutionCollectResult,
  type ExecutionCleanupResult,
} from '../../contracts/src/execution.js';
import { loadWorkspaceRevision } from '../../workspaces/src/index.js';
import { loadProjectManifest } from '../../projects/src/index.js';
import { ArtifactStore } from '../../storage/src/index.js';
import { createInputArchive, verifyInputArchive } from './archive.js';
import {
  EXECUTION_SECCOMP_JSON,
  EXECUTION_SECCOMP_HASH,
  EXECUTION_MASKED_PATHS,
  EXECUTION_READONLY_PATHS,
} from './seccomp.js';
import { LocalDockerTransport, type EngineTransport, type EngineRequest } from './transport.js';
import { guardedProgramStream, type ProgramBrokerPort } from './program-stream.js';
import { PROGRAM_BROKER_LIMITS } from '../../contracts/src/program-broker.js';
import {
  registeredEnvironments,
  matchesImageIdentity,
  artifactProfileHash,
  CONTROL_HASH,
  COLLECTOR,
  userExecConfiguration,
  collectArtifactStream,
  collectLogArtifacts,
} from './artifact-profile.js';

export { LocalDockerTransport, type EngineTransport } from './transport.js';
const API = '/v1.51';
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const PROFILE = Object.freeze({
  version: EXECUTION_PROFILE,
  image: EXECUTION_ENVIRONMENT,
  memoryBytes: EXECUTION_LIMITS.memoryBytes,
  workspaceBytes: EXECUTION_LIMITS.workspaceBytes,
  tmpBytes: 64 * 1024 * 1024,
  pids: EXECUTION_LIMITS.pids,
  nanoCpus: 2_000_000_000,
  user: '1000:1000',
  network: 'none',
  readonlyRootfs: true,
  capDrop: ['ALL'],
  noNewPrivileges: true,
  seccompHash: EXECUTION_SECCOMP_HASH,
  maskedPaths: EXECUTION_MASKED_PATHS,
  readonlyPaths: EXECUTION_READONLY_PATHS,
  logDriver: 'local',
  logMaxSize: '2m',
  logMaxFiles: '1',
  launcher: '/usr/bin/timeout',
  copyScript: 'cp -a -- /input/. /work/ && cd -- "$1" && shift && exec "$@"',
});
export const EXECUTION_PROFILE_HASH = hash(PROFILE);

/** Creates only immutable CAS data; no daemon calls, process execution or host tree traversal. */
export function prepareExecution(
  dataDir: string,
  input: ExecutionRequest,
  selected: ExecutionEnvironment = EXECUTION_ENVIRONMENT,
): PreparedExecution {
  const request = ExecutionRequestSchema.parse(input);
  if (request.programBroker && selected.profile === EXECUTION_PROFILE)
    throw new Error('BROKER_ARTIFACT_PROFILE_REQUIRED');
  const environment = ExecutionEnvironmentSchema.parse(selected),
    profileHash =
      environment.profile === EXECUTION_PROFILE
        ? EXECUTION_PROFILE_HASH
        : environment.profile === 'named-isolated-v1'
          ? hash(environment)
          : artifactProfileHash(environment);
  const revision = loadWorkspaceRevision(dataDir, request.workspaceRevisionHash);
  const manifest = loadProjectManifest(dataDir, revision.project);
  if (
    request.cwdRelative &&
    !manifest.entries.some((e) => e.path.startsWith(`${request.cwdRelative}/`))
  )
    throw new Error('EXECUTION_CWD_NOT_IN_SNAPSHOT');
  const artifacts = new ArtifactStore(dataDir);
  try {
    const requestHash = hash({
      request,
      environment,
      profileHash,
    });
    const prefix = `horae-${requestHash.slice(0, 40)}`;
    return PreparedExecutionSchema.parse({
      version: 1,
      request,
      environment,
      requestHash,
      profileHash,
      inputManifestHash: revision.project.manifestHash,
      inputArchiveHash: artifacts.put(
        createInputArchive(manifest.entries, (h) => artifacts.read(h)),
      ).hash,
      inputEntries: manifest.entries,
      containerName: `${prefix}-job`,
      stagingContainerName: `${prefix}-stage`,
      volumeName: `${prefix}-input`,
    });
  } finally {
    artifacts.close();
  }
}

const Version = z.object({
  Version: z.string(),
  ApiVersion: z.string(),
  MinAPIVersion: z.string().default('1.0'),
  Os: z.string(),
});
const Image = z.object({
  Id: z.string(),
  Os: z.string(),
  Architecture: z.string(),
  RepoDigests: z.array(z.string()).nullable().optional(),
  Config: z.object({
    Volumes: z.record(z.string(), z.unknown()).nullable().optional(),
    Labels: z.record(z.string(), z.string()).nullable().optional(),
  }),
});
const Container = z.object({
  Id: z.string().regex(/^[a-f0-9]{64}$/),
  Name: z.string(),
  Image: z.string(),
  Config: z.object({
    Image: z.string(),
    User: z.string(),
    Entrypoint: z.array(z.string()).nullable(),
    Cmd: z.array(z.string()).nullable(),
    WorkingDir: z.string(),
    Labels: z.record(z.string(), z.string()).nullable(),
    Tty: z.boolean(),
    OpenStdin: z.boolean(),
  }),
  HostConfig: z.record(z.string(), z.unknown()),
  Mounts: z.array(
    z.object({
      Type: z.string(),
      Name: z.string().optional(),
      Destination: z.string(),
      RW: z.boolean(),
    }),
  ),
  State: z.object({
    Status: z.string(),
    Running: z.boolean(),
    Paused: z.boolean().optional(),
    Restarting: z.boolean().optional(),
    ExitCode: z.number(),
    OOMKilled: z.boolean(),
    StartedAt: z.string(),
    FinishedAt: z.string(),
    Error: z.string().optional(),
  }),
});
type Container = z.infer<typeof Container>;
class ExecutionError extends Error {
  constructor(public code: string) {
    super(code);
  }
}
function reason(error: unknown): string {
  return error instanceof ExecutionError ? error.code : 'EXECUTION_BACKEND_UNCERTAIN';
}
function labels(p: PreparedExecution, role: 'stage' | 'job' | 'input'): Record<string, string> {
  return {
    'io.horae.execution': p.environment.profile,
    'io.horae.request': p.requestHash,
    'io.horae.revision': p.request.workspaceRevisionHash,
    'io.horae.profile': p.profileHash,
    'io.horae.role': role,
  };
}
function matches(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected))
    return Array.isArray(actual) && canonicalJson(actual) === canonicalJson(expected);
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([key, value]) =>
      matches((actual as Record<string, unknown>)[key], value),
    );
  }
  return actual === expected;
}
/** Complete fixed create request. No model, renderer, task or environment can extend Docker flags. */
export function containerConfiguration(
  input: PreparedExecution,
  role: 'stage' | 'job',
): Record<string, unknown> {
  const p = DockerPreparedExecutionSchema.parse(input);
  const staging = role === 'stage';
  const exporting = p.environment.profile !== EXECUTION_PROFILE;
  return {
    Image: p.environment.imageDigest,
    User: exporting && !staging ? '1001:1001' : PROFILE.user,
    Entrypoint: [staging ? '/usr/bin/false' : exporting ? '/opt/horae/keeper' : PROFILE.launcher],
    Cmd: staging
      ? []
      : exporting
        ? [String(p.request.timeoutMs + 30000)]
        : [
            '--signal=KILL',
            '--',
            `${p.request.timeoutMs / 1000}s`,
            '/bin/sh',
            '-c',
            PROFILE.copyScript,
            'horae',
            `/work${p.request.cwdRelative ? `/${p.request.cwdRelative}` : ''}`,
            ...p.request.argv,
          ],
    WorkingDir: staging ? '/input' : exporting ? '/' : '/work',
    Env: ['PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/work', 'LANG=C.UTF-8', 'TMPDIR=/tmp', 'CI=1'],
    AttachStdin: false,
    AttachStdout: true,
    AttachStderr: true,
    OpenStdin: false,
    StdinOnce: false,
    Tty: false,
    Labels: labels(p, role),
    Healthcheck: { Test: ['NONE'] },
    StopTimeout: 0,
    HostConfig: {
      AutoRemove: false,
      Privileged: false,
      ReadonlyRootfs: true,
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      CapAdd: [],
      SecurityOpt: ['no-new-privileges:true', `seccomp=${EXECUTION_SECCOMP_JSON}`],
      MaskedPaths: [...EXECUTION_MASKED_PATHS],
      ReadonlyPaths: [...EXECUTION_READONLY_PATHS],
      Memory: PROFILE.memoryBytes,
      MemorySwap: PROFILE.memoryBytes,
      NanoCpus: PROFILE.nanoCpus,
      PidsLimit: PROFILE.pids,
      CgroupnsMode: 'private',
      IpcMode: 'private',
      PidMode: '',
      UTSMode: '',
      RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
      Init: false,
      Binds: [],
      Devices: [],
      DeviceRequests: [],
      PortBindings: {},
      PublishAllPorts: false,
      Mounts: [
        {
          Type: 'volume',
          Source: p.volumeName,
          Target: '/input',
          ReadOnly: !staging,
          VolumeOptions: { NoCopy: true },
        },
      ],
      Tmpfs: staging
        ? {}
        : {
            '/work': 'rw,nosuid,nodev,size=268435456,uid=1000,gid=1000,mode=0700',
            '/tmp': 'rw,nosuid,nodev,noexec,size=67108864,uid=1000,gid=1000,mode=0700',
          },
      ShmSize: 16 * 1024 * 1024,
      Ulimits: [
        { Name: 'nofile', Soft: 1024, Hard: 1024 },
        { Name: 'core', Soft: 0, Hard: 0 },
      ],
      LogConfig: {
        Type: 'local',
        Config: { 'max-size': '2m', 'max-file': '1', compress: 'false' },
      },
    },
  };
}

export class DockerExecutionBackend {
  constructor(
    private readonly dataDir: string,
    private readonly engine: EngineTransport = new LocalDockerTransport(),
  ) {}
  private async raw(input: EngineRequest, statuses: number[] = [200]) {
    const result = await this.engine.request(input);
    if (!statuses.includes(result.status)) throw new ExecutionError(`ENGINE_HTTP_${result.status}`);
    return result;
  }
  private async json(
    method: EngineRequest['method'],
    path: string,
    body?: unknown,
    statuses = [200],
  ): Promise<unknown> {
    const result = await this.raw(
      { method, path, ...(body === undefined ? {} : { body: Buffer.from(canonicalJson(body)) }) },
      statuses,
    );
    if (!result.body.length) return null;
    try {
      return JSON.parse(result.body.toString('utf8')) as unknown;
    } catch {
      throw new ExecutionError('ENGINE_INVALID_JSON');
    }
  }
  private validateIdentity(input: PreparedExecution): DockerPreparedExecution {
    const p = DockerPreparedExecutionSchema.parse(input);
    const expectedProfileHash =
      p.environment.profile === EXECUTION_PROFILE
        ? EXECUTION_PROFILE_HASH
        : artifactProfileHash(p.environment);
    if (p.environment.profile !== EXECUTION_PROFILE && p.environment.controlHash !== CONTROL_HASH)
      throw new ExecutionError('EXECUTION_CONTROL_CHANGED');
    const requestHash = hash({
      request: p.request,
      environment: p.environment,
      profileHash: expectedProfileHash,
    });
    const prefix = `horae-${requestHash.slice(0, 40)}`;
    if (
      p.requestHash !== requestHash ||
      p.profileHash !== expectedProfileHash ||
      p.containerName !== `${prefix}-job` ||
      p.stagingContainerName !== `${prefix}-stage` ||
      p.volumeName !== `${prefix}-input`
    )
      throw new ExecutionError('EXECUTION_DESCRIPTOR_MISMATCH');
    return p;
  }
  private validateInput(input: PreparedExecution): DockerPreparedExecution {
    const p = this.validateIdentity(input);
    const revision = loadWorkspaceRevision(this.dataDir, p.request.workspaceRevisionHash);
    const manifest = loadProjectManifest(this.dataDir, revision.project);
    if (
      p.inputManifestHash !== revision.project.manifestHash ||
      canonicalJson(p.inputEntries) !== canonicalJson(manifest.entries)
    )
      throw new ExecutionError('EXECUTION_DESCRIPTOR_MISMATCH');
    return p;
  }
  async probe(selected?: ExecutionEnvironment): Promise<ExecutionProbe> {
    const environment = DockerExecutionEnvironmentSchema.parse(
      selected ?? registeredEnvironments(this.dataDir)[0] ?? EXECUTION_ENVIRONMENT,
    );
    const base = {
      checkedAt: new Date().toISOString(),
      environment,
      engineVersion: null as string | null,
      apiVersion: null as string | null,
    };
    const unavailable = (
      reasonCode: ExecutionProbe['reasonCode'],
      detail: string,
    ): ExecutionProbe =>
      ExecutionProbeSchema.parse({
        ...base,
        status: 'ENVIRONMENT_UNAVAILABLE',
        reasonCode,
        reason: detail,
      });
    try {
      if (
        environment.profile !== EXECUTION_PROFILE &&
        !registeredEnvironments(this.dataDir).some(
          (e) => canonicalJson(e) === canonicalJson(environment),
        )
      )
        return unavailable(
          'IMAGE_MISMATCH',
          'Execution environment is not registered with this installation',
        );
      const version = Version.parse(await this.json('GET', '/version'));
      base.engineVersion = version.Version;
      base.apiVersion = version.ApiVersion;
      const api = (s: string) =>
        /^\d+\.\d+$/.test(s) ? Number(s.split('.')[0]) * 1000 + Number(s.split('.')[1]) : NaN;
      if (
        version.Os !== 'linux' ||
        !(api(version.MinAPIVersion) <= 1051 && api(version.ApiVersion) >= 1051)
      )
        return unavailable('UNSUPPORTED_ENGINE', 'Linux Docker Engine API 1.51 is required');
      const info = z
        .object({
          OSType: z.literal('linux'),
          MemoryLimit: z.literal(true),
          SwapLimit: z.literal(true),
          PidsLimit: z.literal(true),
          CpuCfsQuota: z.literal(true),
          SecurityOptions: z.array(z.string()),
        })
        .safeParse(await this.json('GET', `${API}/info`));
      if (!info.success || !info.data.SecurityOptions.some((s) => s.startsWith('name=seccomp')))
        return unavailable(
          'UNSUPPORTED_ENGINE',
          'Required cgroup limits and default seccomp are unavailable',
        );
      let image: z.infer<typeof Image>;
      try {
        image = Image.parse(
          await this.json(
            'GET',
            `${API}/images/${encodeURIComponent(environment.imageDigest)}/json`,
          ),
        );
      } catch (error) {
        if (error instanceof ExecutionError && error.code === 'ENGINE_HTTP_404')
          return unavailable('IMAGE_MISSING', 'Pinned offline image is not installed');
        throw error;
      }
      if (
        !matchesImageIdentity(environment, image.Id) ||
        image.Os !== 'linux' ||
        image.Architecture !== 'amd64' ||
        Object.keys(image.Config.Volumes ?? {}).length !== 0 ||
        (environment.profile !== EXECUTION_PROFILE &&
          image.Config.Labels?.['io.horae.control'] !== CONTROL_HASH)
      )
        return unavailable(
          'IMAGE_MISMATCH',
          'Pinned image identity or platform does not match the trusted registry',
        );
      return ExecutionProbeSchema.parse({
        ...base,
        status: 'AVAILABLE',
        reasonCode: 'READY',
        reason: 'Pinned offline execution environment is available',
      });
    } catch {
      return unavailable(
        'ENGINE_UNREACHABLE',
        'Local Docker Linux engine could not be verified; no host execution fallback',
      );
    }
  }
  private async getContainer(nameOrId: string): Promise<Container | null> {
    try {
      return Container.parse(
        await this.json('GET', `${API}/containers/${encodeURIComponent(nameOrId)}/json`),
      );
    } catch (error) {
      if (error instanceof ExecutionError && error.code === 'ENGINE_HTTP_404') return null;
      throw error;
    }
  }
  private verifyContainer(c: Container, p: DockerPreparedExecution, role: 'stage' | 'job'): void {
    const config = containerConfiguration(p, role),
      host = config.HostConfig as Record<string, unknown>;
    const configSubset = Object.fromEntries(
      ['Image', 'User', 'Entrypoint', 'Cmd', 'WorkingDir', 'Labels', 'Tty', 'OpenStdin'].map(
        (k) => [k, config[k]],
      ),
    );
    if (role === 'stage' && c.Config.Cmd === null) configSubset.Cmd = null;
    // Docker normalizes absent collections to null. Check all authority-bearing collections separately.
    const hostSubset = Object.fromEntries(
      [
        'AutoRemove',
        'Privileged',
        'ReadonlyRootfs',
        'NetworkMode',
        'CapDrop',
        'SecurityOpt',
        'MaskedPaths',
        'ReadonlyPaths',
        'Memory',
        'MemorySwap',
        'NanoCpus',
        'PidsLimit',
        'CgroupnsMode',
        'IpcMode',
        'PidMode',
        'UTSMode',
        'RestartPolicy',
        'Init',
        'Tmpfs',
        'LogConfig',
        'ShmSize',
        'Ulimits',
      ].map((k) => [k, host[k]]),
    );
    if (role === 'stage' && c.HostConfig.Tmpfs == null) delete hostSubset.Tmpfs;
    if (
      !matchesImageIdentity(p.environment, c.Image) ||
      c.Name !== `/${role === 'stage' ? p.stagingContainerName : p.containerName}` ||
      !matches(c.Config, configSubset) ||
      !matches(c.HostConfig, hostSubset)
    )
      throw new ExecutionError('EXECUTION_PROFILE_MISMATCH');
    for (const key of [
      'Binds',
      'Devices',
      'DeviceRequests',
      'CapAdd',
      'VolumesFrom',
      'Links',
      'ExtraHosts',
      'GroupAdd',
      'DeviceCgroupRules',
    ]) {
      const value = c.HostConfig[key];
      if (value != null && (!Array.isArray(value) || value.length > 0))
        throw new ExecutionError('EXECUTION_UNEXPECTED_HOST_ACCESS');
    }
    if (
      c.HostConfig.PublishAllPorts === true ||
      Object.keys((c.HostConfig.PortBindings ?? {}) as object).length
    )
      throw new ExecutionError('EXECUTION_UNEXPECTED_NETWORK');
    if (canonicalJson(c.HostConfig.Tmpfs ?? {}) !== canonicalJson(host.Tmpfs))
      throw new ExecutionError('EXECUTION_TMPFS_MISMATCH');
    const mounts = c.Mounts.filter((m) => m.Type !== 'tmpfs');
    if (
      mounts.length !== 1 ||
      mounts[0]!.Type !== 'volume' ||
      mounts[0]!.Name !== p.volumeName ||
      mounts[0]!.Destination !== '/input' ||
      mounts[0]!.RW !== (role === 'stage')
    )
      throw new ExecutionError('EXECUTION_MOUNT_MISMATCH');
    for (const mount of c.Mounts.filter((m) => m.Type === 'tmpfs'))
      if (role === 'stage' || !['/work', '/tmp'].includes(mount.Destination))
        throw new ExecutionError('EXECUTION_MOUNT_MISMATCH');
  }
  private async verifyVolume(p: PreparedExecution): Promise<void> {
    const volume = z
      .object({
        Name: z.string(),
        Driver: z.string(),
        Labels: z.record(z.string(), z.string()).nullable(),
        Options: z.record(z.string(), z.string()).nullable(),
      })
      .parse(await this.json('GET', `${API}/volumes/${p.volumeName}`));
    if (
      volume.Name !== p.volumeName ||
      volume.Driver !== 'local' ||
      !matches(volume.Labels, labels(p, 'input')) ||
      Object.keys(volume.Options ?? {}).length
    )
      throw new ExecutionError('EXECUTION_VOLUME_MISMATCH');
  }
  private async resolve(
    p: DockerPreparedExecution,
    handle?: ExecutionHandle | null,
  ): Promise<{ job: Container | null; stage: Container | null; handle: ExecutionHandle | null }> {
    if (handle) {
      ExecutionHandleSchema.parse(handle);
      if (handle.requestHash !== p.requestHash)
        throw new ExecutionError('EXECUTION_HANDLE_MISMATCH');
    }
    const job = await this.getContainer(handle?.containerId ?? p.containerName);
    const stage = await this.getContainer(handle?.stagingContainerId ?? p.stagingContainerName);
    if (job) this.verifyContainer(job, p, 'job');
    if (stage) {
      this.verifyContainer(stage, p, 'stage');
      if (stage.State.Status !== 'created')
        throw new ExecutionError('STAGING_CONTAINER_WAS_STARTED');
    }
    if (job || stage) await this.verifyVolume(p);
    return {
      job,
      stage,
      handle:
        job && stage
          ? {
              requestHash: p.requestHash,
              containerId: job.Id,
              stagingContainerId: stage.Id,
              ...(handle?.userExecId ? { userExecId: handle.userExecId } : {}),
            }
          : null,
    };
  }
  async prepare(input: PreparedExecution): Promise<ExecutionPrepareResult> {
    try {
      const p = this.validateInput(input);
      // Check the exact deterministic tar once before any daemon effect. Polling and cleanup
      // must not repeatedly rebuild/fsync tens of MiB of immutable input.
      const artifacts = new ArtifactStore(this.dataDir, { readOnly: true });
      const inputBytes = artifacts.read(p.inputArchiveHash);
      const expectedInput = createInputArchive(p.inputEntries, (h) => artifacts.read(h));
      if (!inputBytes.equals(expectedInput))
        throw new ExecutionError('EXECUTION_INPUT_ARCHIVE_MISMATCH');
      const probe = await this.probe(p.environment);
      if (probe.status !== 'AVAILABLE')
        return { status: 'ENVIRONMENT_UNAVAILABLE', handle: null, reason: probe.reasonCode };
      // These identities must be durably reserved before this call. There is deliberately no create retry.
      if (
        (await this.getContainer(p.containerName)) ||
        (await this.getContainer(p.stagingContainerName))
      )
        throw new ExecutionError('EXECUTION_IDENTITY_ALREADY_EXISTS');
      const volumeCheck = await this.engine.request({
        method: 'GET',
        path: `${API}/volumes/${p.volumeName}`,
      });
      if (volumeCheck.status !== 404)
        throw new ExecutionError('EXECUTION_VOLUME_ALREADY_EXISTS_OR_UNKNOWN');
      await this.json(
        'POST',
        `${API}/volumes/create`,
        { Name: p.volumeName, Driver: 'local', Labels: labels(p, 'input'), DriverOpts: {} },
        [201],
      );
      await this.verifyVolume(p);
      const stage = z
        .object({ Id: z.string() })
        .parse(
          await this.json(
            'POST',
            `${API}/containers/create?name=${p.stagingContainerName}`,
            containerConfiguration(p, 'stage'),
            [201],
          ),
        );
      const stageInspection = await this.getContainer(stage.Id);
      if (!stageInspection) throw new ExecutionError('STAGING_CONTAINER_MISSING');
      this.verifyContainer(stageInspection, p, 'stage');
      await this.raw({
        method: 'PUT',
        path: `${API}/containers/${stage.Id}/archive?path=%2Finput&noOverwriteDirNonDir=1`,
        body: inputBytes,
        contentType: 'application/x-tar',
      });
      const readBack = await this.raw({
        method: 'GET',
        path: `${API}/containers/${stage.Id}/archive?path=%2Finput`,
        maxBytes: EXECUTION_LIMITS.archiveBytes,
      });
      verifyInputArchive(readBack.body, p.inputEntries);
      await this.json(
        'POST',
        `${API}/containers/create?name=${p.containerName}`,
        containerConfiguration(p, 'job'),
        [201],
      );
      const resolved = await this.resolve(p);
      if (!resolved.handle || resolved.job?.State.Status !== 'created')
        throw new ExecutionError('EXECUTION_PREPARE_INCOMPLETE');
      if (p.environment.profile !== EXECUTION_PROFILE) {
        await this.raw(
          { method: 'POST', path: `${API}/containers/${resolved.handle.containerId}/start` },
          [204],
        );
        await this.controlExec(
          p,
          resolved.handle,
          ['/bin/cp', '-a', '--', '/input/.', '/work/'],
          32768,
          Date.now() + 30000,
        );
        const created = z
          .object({ Id: z.string().regex(/^[a-f0-9]{64}$/) })
          .parse(
            await this.json(
              'POST',
              `${API}/containers/${resolved.handle.containerId}/exec`,
              userExecConfiguration(p),
              [201],
            ),
          );
        resolved.handle.userExecId = created.Id;
        // Return the exec identity for durable settlement before START can be released.
        await this.inspectExec(p, resolved.handle, created.Id, userExecConfiguration(p).Cmd);
      }
      return {
        status: 'PREPARED',
        handle: resolved.handle,
        reason:
          p.environment.profile === EXECUTION_PROFILE
            ? 'Input archive read-back and fixed isolation profile verified; no container has started'
            : 'Input read-back and fixed control verified; user exec identity reserved but not started',
      };
    } catch (error) {
      return {
        status: error instanceof ExecutionError ? 'ERROR' : 'UNKNOWN',
        handle: null,
        reason: reason(error),
      };
    }
  }
  private async inspectExec(
    p: PreparedExecution,
    handle: ExecutionHandle,
    id: string,
    argv: string[],
  ) {
    const value = z
      .object({
        ID: z.string(),
        ContainerID: z.string(),
        Running: z.boolean(),
        ExitCode: z.number().int().nullable(),
        OpenStdin: z.boolean(),
        ProcessConfig: z.object({
          entrypoint: z.string(),
          arguments: z.array(z.string()),
          user: z.string(),
          privileged: z.boolean().optional(),
          tty: z.boolean(),
        }),
      })
      .parse(await this.json('GET', `${API}/exec/${id}/json`));
    if (
      value.ID !== id ||
      value.ContainerID !== handle.containerId ||
      value.OpenStdin !==
        (!!p.request.programBroker &&
          canonicalJson(argv) === canonicalJson(userExecConfiguration(p).Cmd)) ||
      value.ProcessConfig.user !== '1000:1000' ||
      value.ProcessConfig.privileged === true ||
      value.ProcessConfig.tty ||
      canonicalJson([value.ProcessConfig.entrypoint, ...value.ProcessConfig.arguments]) !==
        canonicalJson(argv)
    )
      throw new ExecutionError('EXECUTION_PROCESS_MISMATCH');
    return value;
  }
  private async controlExec(
    p: DockerPreparedExecution,
    handle: ExecutionHandle,
    argv: string[],
    limit: number,
    deadline: number,
  ): Promise<Buffer> {
    const r = await this.resolve(p, handle);
    if (!r.job?.State.Running) throw new ExecutionError('EXECUTION_KEEPER_MISSING');
    const value = z.object({ Id: z.string().regex(/^[a-f0-9]{64}$/) }).parse(
      await this.json(
        'POST',
        `${API}/containers/${handle.containerId}/exec`,
        {
          AttachStdin: false,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          Privileged: false,
          User: '1000:1000',
          WorkingDir: '/',
          Env: ['PATH=/usr/local/bin:/usr/bin:/bin', 'LANG=C.UTF-8'],
          Cmd: argv,
        },
        [201],
      ),
    );
    await this.inspectExec(p, handle, value.Id, argv);
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw new ExecutionError('EXECUTION_COLLECTION_DEADLINE');
    const response = await this.raw({
      method: 'POST',
      path: `${API}/exec/${value.Id}/start`,
      body: Buffer.from(canonicalJson({ Detach: false, Tty: false })),
      maxBytes: limit + 65536,
      timeoutMs,
    });
    const parsed = demultiplexLogs(response.body, limit, response.truncated),
      observed = await this.inspectExec(p, handle, value.Id, argv);
    if (observed.Running || observed.ExitCode !== 0 || parsed.truncated || Date.now() > deadline)
      throw new ExecutionError('EXECUTION_CONTROL_INCOMPLETE');
    return parsed.stdout;
  }
  private unknown(handle: ExecutionHandle | null, detail: string): ExecutionObservation {
    return {
      state: 'UNKNOWN',
      handle,
      exitCode: null,
      oomKilled: null,
      startedAt: null,
      finishedAt: null,
      observedAt: new Date().toISOString(),
      reason: detail,
    };
  }
  async inspect(
    input: PreparedExecution,
    handle?: ExecutionHandle | null,
  ): Promise<ExecutionObservation> {
    try {
      const p = this.validateIdentity(input),
        r = await this.resolve(p, handle);
      if (!r.job)
        return {
          ...this.unknown(
            r.handle,
            'Original execution container is missing; never recreate or restart after release',
          ),
          state: 'MISSING',
        };
      if (p.environment.profile !== EXECUTION_PROFILE) {
        if (!handle?.userExecId)
          return this.unknown(
            r.handle,
            'User exec identity was not durably recorded; never recreate it',
          );
        const exec = await this.inspectExec(
          p,
          handle,
          handle.userExecId,
          userExecConfiguration(p).Cmd,
        );
        return ExecutionObservationSchema.parse({
          state: exec.Running ? 'RUNNING' : exec.ExitCode === null ? 'CREATED' : 'EXITED',
          handle,
          exitCode: exec.Running ? null : exec.ExitCode,
          oomKilled: r.job.State.OOMKilled,
          startedAt: r.job.State.StartedAt,
          finishedAt: null,
          observedAt: new Date().toISOString(),
          reason: !r.job.State.Running ? 'Keeper stopped; output collection may be incomplete' : '',
        });
      }
      const s = r.job.State;
      const state =
        s.Status === 'created'
          ? 'CREATED'
          : s.Status === 'exited' && !s.Running
            ? 'EXITED'
            : s.Status === 'running' && s.Running
              ? 'RUNNING'
              : 'UNKNOWN';
      return ExecutionObservationSchema.parse({
        state,
        handle: r.handle ?? handle ?? null,
        exitCode: state === 'EXITED' ? s.ExitCode : null,
        oomKilled: state === 'EXITED' ? s.OOMKilled : null,
        startedAt: s.StartedAt,
        finishedAt: s.FinishedAt,
        observedAt: new Date().toISOString(),
        reason:
          state === 'UNKNOWN'
            ? 'Container is paused, restarting, dead or in an unrecognized state'
            : s.Error
              ? 'Container runtime reported an execution error'
              : '',
      });
    } catch (error) {
      return this.unknown(handle ?? null, reason(error));
    }
  }
  async start(
    input: PreparedExecution,
    handle?: ExecutionHandle | null,
    broker?: ProgramBrokerPort,
  ): Promise<ExecutionObservation> {
    try {
      const p = this.validateInput(input),
        r = await this.resolve(p, handle);
      if (p.environment.profile !== EXECUTION_PROFILE) {
        if (!r.job?.State.Running || !handle?.userExecId)
          throw new ExecutionError('EXECUTION_NOT_STARTABLE');
        const exec = await this.inspectExec(
          p,
          handle,
          handle.userExecId,
          userExecConfiguration(p).Cmd,
        );
        if (exec.Running || exec.ExitCode !== null)
          throw new ExecutionError('EXECUTION_ALREADY_STARTED');
        if (p.request.programBroker) {
          if (!broker || !this.engine.execStream)
            throw new ExecutionError('BROKER_TRANSPORT_REQUIRED');
          const messages = guardedProgramStream(p.request, broker, () => this.inspect(p, handle));
          let monitoring: Promise<void> | null = null,
            stopping = false;
          const timer = setInterval(() => {
            if (monitoring || stopping) return;
            monitoring = (async () => {
              if (!(await broker.canContinue())) {
                stopping = true;
                await this.cancel(p, handle);
              }
            })()
              .catch(async () => {
                stopping = true;
                await this.cancel(p, handle);
              })
              .finally(() => {
                monitoring = null;
              });
          }, 250);
          try {
            await this.engine.execStream({
              execId: handle.userExecId,
              timeoutMs: p.request.timeoutMs + 5000,
              maxBytes: PROGRAM_BROKER_LIMITS.wireBytes,
              onOutput: async (stream, data, write) => {
                if (stream === 1) await messages.feed(data, write);
              },
            });
            messages.finish();
          } catch (error) {
            await this.cancel(p, handle);
            const observation = await this.inspect(p, handle);
            return {
              ...observation,
              reason: error instanceof Error ? error.message : 'BROKER_STREAM_FAILED',
            };
          } finally {
            clearInterval(timer);
            if (monitoring) await monitoring;
          }
          return this.inspect(p, handle);
        }
        await this.json('POST', `${API}/exec/${handle.userExecId}/start`, {
          Detach: true,
          Tty: false,
        });
        return this.inspect(p, handle);
      }
      if (!r.job || !r.stage || !r.handle || r.job.State.Status !== 'created')
        throw new ExecutionError('EXECUTION_NOT_STARTABLE');
      // Recheck the immutable materialized input immediately before the unique START release.
      const archive = await this.raw({
        method: 'GET',
        path: `${API}/containers/${r.stage.Id}/archive?path=%2Finput`,
        maxBytes: EXECUTION_LIMITS.archiveBytes,
      });
      verifyInputArchive(archive.body, p.inputEntries);
      await this.raw({ method: 'POST', path: `${API}/containers/${r.job.Id}/start` }, [204]);
      return this.inspect(p, r.handle);
    } catch (error) {
      return this.unknown(handle ?? null, reason(error));
    }
  }
  async cancel(
    input: PreparedExecution,
    handle?: ExecutionHandle | null,
  ): Promise<ExecutionObservation> {
    try {
      const p = this.validateIdentity(input),
        r = await this.resolve(p, handle);
      if (
        p.environment.profile !== EXECUTION_PROFILE &&
        r.job?.State.Running &&
        handle?.userExecId
      ) {
        try {
          await this.controlExec(
            p,
            handle,
            ['/usr/local/bin/node', COLLECTOR, 'quiesce'],
            32768,
            Date.now() + 10000,
          );
          return this.inspect(p, handle);
        } catch {
          /* Stop the whole namespace if quiescence cannot be confirmed. */
        }
      }
      if (r.job && r.job.State.Running)
        await this.raw(
          { method: 'POST', path: `${API}/containers/${r.job.Id}/kill?signal=SIGKILL` },
          [204, 409],
        );
      return this.inspect(p, r.handle ?? handle);
    } catch (error) {
      return this.unknown(handle ?? null, reason(error));
    }
  }
  async collect(
    input: PreparedExecution,
    handle?: ExecutionHandle | null,
  ): Promise<ExecutionCollectResult> {
    try {
      const p = this.validateIdentity(input),
        observation = await this.inspect(p, handle);
      if (observation.state !== 'EXITED' || !observation.handle)
        return { status: 'UNKNOWN', output: null, reason: 'Execution exit is not confirmed' };
      if (p.environment.profile !== EXECUTION_PROFILE) {
        const deadline = Date.now() + 30000,
          h = observation.handle;
        if (!h.userExecId || observation.exitCode === null)
          throw new ExecutionError('EXECUTION_IDENTITY_MISSING');
        const r = await this.resolve(p, h);
        if (!r.job?.State.Running)
          return {
            status: 'ERROR',
            output: null,
            reason: 'OUTPUT_INCOMPLETE: keeper stopped before export',
          };
        await this.controlExec(
          p,
          h,
          ['/usr/local/bin/node', COLLECTOR, 'quiesce'],
          32768,
          deadline,
        );
        const wire = await this.controlExec(
          p,
          h,
          [
            '/usr/local/bin/node',
            COLLECTOR,
            'collect',
            canonicalJson(p.request.exportPaths ?? []),
            String(p.request.outputLimitBytes),
          ],
          48 * 1048576,
          deadline,
        );
        const output = collectArtifactStream(
          this.dataDir,
          p,
          { containerId: h.containerId, userExecId: h.userExecId, exitCode: observation.exitCode },
          wire,
        );
        return {
          status: 'COLLECTED',
          output: ExecutionOutputSchema.parse({ ...output, observation }),
          reason:
            'Original exec exit, writer quiescence, exported paths and content hashes verified',
        };
      }
      const response = await this.raw({
        method: 'GET',
        path: `${API}/containers/${observation.handle.containerId}/logs?stdout=1&stderr=1&timestamps=0&follow=0&tail=all`,
        maxBytes: p.request.outputLimitBytes + 65536,
        allowTruncation: true,
      });
      const parsed = demultiplexLogs(response.body, p.request.outputLimitBytes, response.truncated);
      return {
        status: 'COLLECTED',
        reason:
          'Bounded log evidence only; exit zero is not acceptance and rotation completeness is not proven',
        output: collectLogArtifacts(this.dataDir, parsed, observation),
      };
    } catch (error) {
      return {
        status: input.environment.profile !== EXECUTION_PROFILE ? 'ERROR' : 'UNKNOWN',
        output: null,
        reason:
          input.environment.profile !== EXECUTION_PROFILE
            ? 'OUTPUT_INCOMPLETE: ' + reason(error)
            : reason(error),
      };
    }
  }
  async cleanup(
    input: PreparedExecution,
    handle?: ExecutionHandle | null,
  ): Promise<ExecutionCleanupResult> {
    try {
      const p = this.validateIdentity(input),
        r = await this.resolve(p, handle);
      if (r.job?.State.Running && p.environment.profile !== EXECUTION_PROFILE) {
        if (handle?.userExecId) {
          const exec = await this.inspectExec(
            p,
            handle,
            handle.userExecId,
            userExecConfiguration(p).Cmd,
          );
          if (exec.Running)
            return { status: 'ERROR', reason: 'User execution must stop before cleanup' };
        }
        await this.raw(
          { method: 'POST', path: `${API}/containers/${r.job.Id}/kill?signal=SIGKILL` },
          [204, 409],
        );
        const stopped = await this.getContainer(r.job.Id);
        if (stopped?.State.Running)
          return { status: 'UNKNOWN', reason: 'Keeper stop was not confirmed' };
      } else if (r.job?.State.Running)
        return { status: 'ERROR', reason: 'Execution must be confirmed stopped before cleanup' };
      // Remove only exact owned identities, never broad prune, never force-remove a running job.
      for (const c of [r.job, r.stage])
        if (c)
          await this.raw(
            { method: 'DELETE', path: `${API}/containers/${c.Id}?force=0&v=0` },
            [204, 404],
          );
      try {
        await this.verifyVolume(p);
      } catch (error) {
        if (error instanceof ExecutionError && error.code === 'ENGINE_HTTP_404')
          return { status: 'CLEANED', reason: 'Owned resources absent' };
        throw error;
      }
      await this.raw(
        { method: 'DELETE', path: `${API}/volumes/${p.volumeName}?force=0` },
        [204, 404],
      );
      return { status: 'CLEANED', reason: 'Exact owned containers and input volume removed' };
    } catch (error) {
      return { status: 'UNKNOWN', reason: reason(error) };
    }
  }
}

export function demultiplexLogs(
  bytes: Buffer,
  limit: number,
  transportTruncated = false,
): { stdout: Buffer; stderr: Buffer; truncated: boolean } {
  const out: Buffer[] = [],
    err: Buffer[] = [];
  let offset = 0,
    retained = 0,
    truncated = transportTruncated;
  while (offset < bytes.length) {
    if (bytes.length - offset < 8) {
      if (transportTruncated) {
        truncated = true;
        break;
      }
      throw new ExecutionError('INVALID_LOG_FRAME');
    }
    const stream = bytes[offset],
      size = bytes.readUInt32BE(offset + 4);
    if (
      (stream !== 1 && stream !== 2) ||
      bytes[offset + 1] ||
      bytes[offset + 2] ||
      bytes[offset + 3]
    )
      throw new ExecutionError('INVALID_LOG_FRAME');
    const available = Math.min(size, bytes.length - offset - 8),
      take = Math.min(available, Math.max(0, limit - retained));
    (stream === 1 ? out : err).push(bytes.subarray(offset + 8, offset + 8 + take));
    retained += take;
    if (take < size) truncated = true;
    if (available < size) {
      if (!transportTruncated) throw new ExecutionError('INVALID_LOG_FRAME');
      break;
    }
    offset += 8 + size;
  }
  return { stdout: Buffer.concat(out), stderr: Buffer.concat(err), truncated };
}
