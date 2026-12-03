import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { HoraeError } from '../../contracts/src/index.js';
import {
  NativeSandboxInputSchema,
  type NativeSandboxInput,
  type NativeSandboxResult,
} from '../../contracts/src/native-sandbox.js';
import type { KernelClient } from '../../kernel/src/index.js';
import {
  nativeExecutable,
  prepareNativeSandbox,
  type NativeSandbox,
} from '../../host/src/native-sandbox.js';
import { ArtifactStore } from '../../storage/src/index.js';
import {
  assertWorkspaceSource,
  resolveWorkspaceSource,
  workspaceSourceManifest,
} from './workspace-source.js';

const MAX_RUNS = 4;
const MAX_EXPORT_BYTES = 512 * 1024;
const PREFIX = 'horae-native-sandbox-';

function inside(directory: string, file: string): boolean {
  const from = relative(directory, file);
  return from !== '..' && !from.startsWith('..' + sep) && !isAbsolute(from);
}

async function exportFiles(
  workspace: string,
  paths: string[],
): Promise<NativeSandboxResult['files']> {
  const files: NativeSandboxResult['files'] = [];
  let remaining = MAX_EXPORT_BYTES;
  for (const path of new Set(paths)) {
    const requested = join(workspace, path);
    try {
      const file = await realpath(requested);
      const details = await lstat(requested);
      if (
        !inside(workspace, file) ||
        !details.isFile() ||
        details.isSymbolicLink() ||
        details.nlink !== 1
      ) {
        files.push({ path, status: 'UNSAFE' });
        continue;
      }
      if (details.size > remaining) {
        files.push({ path, status: 'TOO_LARGE' });
        continue;
      }
      const bytes = await readFile(file);
      if (bytes.length > remaining) {
        files.push({ path, status: 'TOO_LARGE' });
        continue;
      }
      remaining -= bytes.length;
      files.push({
        path,
        status: 'EXPORTED',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        dataBase64: bytes.toString('base64'),
      });
    } catch (error) {
      files.push({
        path,
        status:
          error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
            ? 'MISSING'
            : 'UNSAFE',
      });
    }
  }
  return files;
}

/** Run the user's command against an isolated staging of the authorized immutable source. */
export class WorkspaceSandboxService {
  private readonly jobs = new Map<AbortController, Promise<NativeSandboxResult>>();
  private stopped = false;

  constructor(
    private readonly dataDir: string,
    private readonly kernel: Pick<KernelClient, 'request'>,
  ) {}

  async run(raw: unknown): Promise<NativeSandboxResult> {
    if (this.stopped) throw new HoraeError('SERVICE_STOPPING', 'The native sandbox is stopping');
    const input = NativeSandboxInputSchema.parse(raw);
    if (this.jobs.size >= MAX_RUNS)
      throw new HoraeError('NATIVE_SANDBOX_BUSY', 'The native sandbox is at capacity');
    const abort = new AbortController();
    const job = this.execute(input, abort.signal);
    this.jobs.set(abort, job);
    try {
      return await job;
    } finally {
      this.jobs.delete(abort);
    }
  }

  private async execute(
    { taskId, query }: NativeSandboxInput,
    signal: AbortSignal,
  ): Promise<NativeSandboxResult> {
    const source = await resolveWorkspaceSource(this.kernel, taskId, query.revisionHash);
    const manifest = workspaceSourceManifest(this.dataDir, source);
    const artifacts = new ArtifactStore(this.dataDir, { readOnly: true });
    const exe = await nativeExecutable(query.argv[0]!);
    const temporaryRoot = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporaryRoot, PREFIX));
    let sandbox: NativeSandbox | undefined;
    try {
      const workspace = join(directory, 'workspace');
      const temporary = join(directory, 'tmp');
      const runtime = join(directory, 'runtime');
      await Promise.all([workspace, temporary, runtime].map((path) => mkdir(path)));
      sandbox = await prepareNativeSandbox({
        directory,
        workspace,
        temporary,
        runtime,
        writable: query.access === 'WORKSPACE_WRITE',
      });
      for (const entry of manifest.entries) {
        signal.throwIfAborted();
        const target = join(workspace, entry.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, artifacts.read(entry.artifactHash), {
          flag: 'wx',
          mode: 0o600,
        });
      }
      const cwd = join(workspace, query.cwd);
      if (
        !(await stat(cwd).then(
          (value) => value.isDirectory(),
          () => false,
        ))
      )
        throw new HoraeError(
          'NATIVE_SANDBOX_CWD_NOT_FOUND',
          'The requested working directory is unavailable',
        );
      await assertWorkspaceSource(this.kernel, taskId, source);
      signal.throwIfAborted();
      const { outcome, launched } = await sandbox.run(
        {
          exe,
          cwd,
          argv: query.argv,
          env: {},
          timeoutMs: query.timeoutMs,
          maxOutputBytes: query.maxOutputBytes,
          stdin: query.stdin ?? null,
        },
        signal,
      );
      if (!launched && !outcome.timedOut)
        throw new HoraeError(
          'NATIVE_SANDBOX_LAUNCH_UNCONFIRMED',
          'The isolated process launch could not be confirmed',
        );
      await assertWorkspaceSource(this.kernel, taskId, source);
      return {
        taskId,
        revisionHash: source.revisionHash,
        mechanism: sandbox.mechanism,
        launchConfirmed: launched,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        timedOut: outcome.timedOut,
        outputTruncated: outcome.truncated,
        durationMs: outcome.durationMs,
        files: launched && !outcome.timedOut ? await exportFiles(workspace, query.exportPaths) : [],
      };
    } finally {
      await sandbox?.close();
      const resolved = await realpath(directory).catch(() => null);
      if (resolved && dirname(resolved) === temporaryRoot && basename(resolved).startsWith(PREFIX))
        await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    for (const abort of this.jobs.keys()) abort.abort();
    await Promise.allSettled(this.jobs.values());
  }
}
