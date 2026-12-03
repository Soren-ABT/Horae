import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  ArtifactExecutionEnvironmentSchema,
  EXECUTION_ENVIRONMENT,
  EXECUTION_PROFILE,
  WORKSPACE_EXECUTION_DIRECTORY,
  type DockerExecutionEnvironment,
  type PreparedExecution,
  ExecutionArtifactManifestSchema,
  type ExecutionArtifactManifest,
  ExecutionOutputSchema,
  type ExecutionObservation,
} from '../../contracts/src/execution.js';
import { ProjectPathSchema } from '../../contracts/src/project.js';
import { ArtifactStore } from '../../storage/src/index.js';
import { EXECUTION_SECCOMP_HASH } from './seccomp.js';

export const CONTROL_HASH = '409913a7cf190d7c7e71dd6fbcb78de8309db65656b451de44dd58b0af32cb52';
export const USER_EXEC_SCRIPT =
  'exec /usr/bin/timeout --signal=KILL -- "$@" > /tmp/horae.stdout 2> /tmp/horae.stderr';
export const BROKER_EXEC_SCRIPT =
  ': > /tmp/horae.stdout; exec /usr/bin/timeout --signal=KILL -- "$@" 2> /tmp/horae.stderr';
export const COLLECTOR = '/opt/horae/collector.mjs';
export const registrySchema = z.strictObject({
  version: z.literal(1),
  environments: z.array(ArtifactExecutionEnvironmentSchema).min(1).max(2),
});
export function registeredEnvironments(dataDir: string) {
  try {
    const registry = registrySchema.parse(
      JSON.parse(readFileSync(join(dataDir, 'execution-environments.json'), 'utf8')),
    );
    if (registry.environments.some((e) => e.controlHash !== CONTROL_HASH))
      throw new Error('EXECUTION_CONTROL_CHANGED');
    return registry.environments;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
export function matchesImageIdentity(environment: DockerExecutionEnvironment, id: string): boolean {
  // The classic image store reports the config ID. Containerd reports the pinned OCI manifest ID.
  return (
    id === environment.imageId ||
    (environment.profile === EXECUTION_PROFILE &&
      EXECUTION_ENVIRONMENT.imageDigest.endsWith('@' + id))
  );
}
export function artifactProfileHash(environment: DockerExecutionEnvironment) {
  return createHash('sha256')
    .update(
      canonicalJson({
        environment,
        controlHash: CONTROL_HASH,
        seccompHash: EXECUTION_SECCOMP_HASH,
        keeper: '/opt/horae/keeper',
        keeperUid: '1001:1001',
        userUid: '1000:1000',
        userExecScript: USER_EXEC_SCRIPT,
        brokerExecScript: BROKER_EXEC_SCRIPT,
        collectionMs: 30000,
        memory: 1073741824,
        work: 268435456,
        tmp: 67108864,
        pids: 128,
        nanoCpus: 2000000000,
      }),
    )
    .digest('hex');
}
export function userExecConfiguration(p: PreparedExecution) {
  return {
    AttachStdin: !!p.request.programBroker,
    AttachStdout: !!p.request.programBroker,
    AttachStderr: false,
    Tty: false,
    Privileged: false,
    User: '1000:1000',
    WorkingDir: `${WORKSPACE_EXECUTION_DIRECTORY}${p.request.cwdRelative ? '/' + p.request.cwdRelative : ''}`,
    Env: [
      'PATH=/usr/local/bin:/usr/bin:/bin',
      'HOME=/work',
      'LANG=C.UTF-8',
      'TMPDIR=/tmp',
      'CI=1',
      ...(p.request.programBroker ? [`HORAE_PROGRAM_JOB_ID=${p.request.jobId}`] : []),
    ],
    Cmd: [
      '/bin/sh',
      '-c',
      p.request.programBroker ? BROKER_EXEC_SCRIPT : USER_EXEC_SCRIPT,
      'horae',
      `${p.request.timeoutMs / 1000}s`,
      ...p.request.argv,
    ],
  };
}
const WireFile = z.strictObject({
  kind: z.literal('file'),
  path: ProjectPathSchema,
  size: z
    .number()
    .int()
    .min(0)
    .max(8 * 1048576),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  data: z.string(),
});
const WireLog = z.strictObject({
  kind: z.literal('log'),
  stream: z.enum(['stdout', 'stderr']),
  size: z.number().int().min(0).max(1048576),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  data: z.string(),
  truncated: z.boolean(),
});
const WireEnd = z.strictObject({
  kind: z.literal('end'),
  totalBytes: z
    .number()
    .int()
    .min(0)
    .max(32 * 1048576),
});

/** The export protocol is data only. No daemon archive is ever extracted on the host. */
export function collectArtifactStream(
  dataDir: string,
  p: PreparedExecution,
  identity: { containerId: string; userExecId: string; exitCode: number },
  wire: Buffer,
) {
  if (
    p.environment.profile === 'docker-offline-v1' ||
    wire.length > 48 * 1048576 ||
    !wire.length ||
    wire[wire.length - 1] !== 10
  )
    throw new Error('OUTPUT_INCOMPLETE');
  const artifacts = new ArtifactStore(dataDir),
    entries: ExecutionArtifactManifest['entries'] = [],
    seen = new Set<string>(),
    logs = new Map<string, { hash: string; size: number; truncated: boolean }>();
  let total = 0,
    ended = false;
  try {
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(wire).split('\n');
    lines.pop();
    for (const line of lines) {
      if (ended) throw new Error('OUTPUT_AFTER_END');
      const item = z
        .discriminatedUnion('kind', [WireFile, WireLog, WireEnd])
        .parse(JSON.parse(line));
      if (item.kind === 'end') {
        if (item.totalBytes !== total) throw new Error('OUTPUT_TOTAL_MISMATCH');
        ended = true;
        continue;
      }
      const bytes = Buffer.from(item.data, 'base64');
      if (
        bytes.toString('base64') !== item.data ||
        bytes.length !== item.size ||
        createHash('sha256').update(bytes).digest('hex') !== item.hash
      )
        throw new Error('OUTPUT_HASH_MISMATCH');
      if (item.kind === 'log') {
        if (logs.has(item.stream)) throw new Error('OUTPUT_DUPLICATE_LOG');
        logs.set(item.stream, {
          hash: artifacts.put(bytes).hash,
          size: item.size,
          truncated: item.truncated,
        });
        continue;
      }
      if (seen.has(item.path) || seen.has(item.path.toLowerCase()))
        throw new Error('OUTPUT_DUPLICATE_PATH');
      if (
        p.request.exportPaths?.length &&
        !p.request.exportPaths.some(
          (root) => item.path === root || item.path.startsWith(root + '/'),
        )
      )
        throw new Error('OUTPUT_OUTSIDE_SELECTION');
      seen.add(item.path);
      seen.add(item.path.toLowerCase());
      total += item.size;
      if (total > 32 * 1048576 || entries.length >= 5000) throw new Error('OUTPUT_LIMIT');
      entries.push({ path: item.path, artifactHash: artifacts.put(bytes).hash, size: item.size });
    }
    const stdout = logs.get('stdout'),
      stderr = logs.get('stderr');
    if (!ended || !stdout || !stderr || stdout.size + stderr.size > p.request.outputLimitBytes)
      throw new Error('OUTPUT_INCOMPLETE');
    const manifest = ExecutionArtifactManifestSchema.parse({
      version: 1,
      kind: 'execution-artifacts',
      jobId: p.request.jobId,
      requestHash: p.requestHash,
      workspaceRevisionHash: p.request.workspaceRevisionHash,
      ...identity,
      profile: p.environment.profile,
      environmentHash: createHash('sha256').update(canonicalJson(p.environment)).digest('hex'),
      entries: entries.sort((a, b) => a.path.localeCompare(b.path)),
      totalBytes: total,
      writersQuiescent: true,
    });
    const artifactManifestHash = artifacts.put(canonicalJson(manifest)).hash;
    return {
      artifactManifestHash,
      stdoutHash: stdout.hash,
      stderrHash: stderr.hash,
      stdoutBytes: stdout.size,
      stderrBytes: stderr.size,
      truncated: stdout.truncated || stderr.truncated,
      completeness: 'OUTPUTS_VERIFIED' as const,
    };
  } finally {
    artifacts.close();
  }
}

export function collectLogArtifacts(
  dataDir: string,
  logs: { stdout: Buffer; stderr: Buffer; truncated: boolean },
  observation: ExecutionObservation,
) {
  const artifacts = new ArtifactStore(dataDir);
  try {
    return ExecutionOutputSchema.parse({
      stdoutHash: artifacts.put(logs.stdout).hash,
      stderrHash: artifacts.put(logs.stderr).hash,
      stdoutBytes: logs.stdout.length,
      stderrBytes: logs.stderr.length,
      truncated: logs.truncated,
      completeness: 'NOT_PROVEN',
      observation,
    });
  } finally {
    artifacts.close();
  }
}

export function verifyExecutionArtifacts(
  artifacts: ArtifactStore,
  hash: string,
  p: PreparedExecution,
  identity: { containerId: string; userExecId?: string | undefined; exitCode: number | null },
) {
  const manifest = ExecutionArtifactManifestSchema.parse(
    JSON.parse(artifacts.read(hash).toString('utf8')),
  );
  if (
    manifest.jobId !== p.request.jobId ||
    manifest.requestHash !== p.requestHash ||
    manifest.workspaceRevisionHash !== p.request.workspaceRevisionHash ||
    manifest.environmentHash !==
      createHash('sha256').update(canonicalJson(p.environment)).digest('hex') ||
    manifest.containerId !== identity.containerId ||
    manifest.userExecId !== identity.userExecId ||
    manifest.exitCode !== identity.exitCode
  )
    throw new Error('OUTPUT_IDENTITY_MISMATCH');
  let bytes = 0;
  const paths = new Set<string>();
  for (const entry of manifest.entries) {
    const content = artifacts.read(entry.artifactHash);
    bytes += content.length;
    if (
      paths.has(entry.path.toLowerCase()) ||
      content.length !== entry.size ||
      createHash('sha256').update(content).digest('hex') !== entry.artifactHash
    )
      throw new Error('OUTPUT_CONTENT_MISMATCH');
    paths.add(entry.path.toLowerCase());
  }
  if (bytes !== manifest.totalBytes) throw new Error('OUTPUT_TOTAL_MISMATCH');
  return manifest;
}
