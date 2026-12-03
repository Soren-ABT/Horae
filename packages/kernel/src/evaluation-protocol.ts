import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve, relative, dirname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { ArtifactStore, openStore, type Store } from '../../storage/src/index.js';

function projectRoot() {
  const parent = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  return basename(parent) === 'dist' ? dirname(parent) : parent;
}
/** Fingerprint the executable modules used by the worker, not a caller-supplied success flag. */
export function evaluationBuild(artifacts: ArtifactStore, root = projectRoot()) {
  const base = resolve(root, 'dist/packages');
  if (!existsSync(base))
    throw new HoraeError(
      'EVAL_BUILD_REQUIRED',
      'Build the runtime before freezing evaluation inputs',
    );
  const files: Array<{ path: string; hash: string }> = [];
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.isSymbolicLink())
        throw new HoraeError('EVAL_BUILD_LINK', 'Runtime build must contain ordinary files');
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.js'))
        files.push({
          path: relative(base, full).replaceAll('\\', '/'),
          hash: createHash('sha256').update(readFileSync(full)).digest('hex'),
        });
    }
  };
  walk(base);
  return artifacts.put(canonicalJson({ kind: 'horae-runtime-build-v1', files })).hash;
}
export interface ProtocolRun {
  kind: 'executed-protocol-v1';
  buildHash: string;
  checks: Array<{
    name: string;
    command: string;
    args: string[];
    exitCode: number | null;
    signal: string | null;
    outputHash: string;
  }>;
  startedAt: number;
  finishedAt: number;
}
export async function runEvaluationProtocol(
  dataDir: string,
  input: { cwd: string; checks: Array<{ name: string; command: string; args: string[] }> },
) {
  if (!input.checks.length || new Set(input.checks.map((c) => c.name)).size !== input.checks.length)
    throw new HoraeError('EVAL_PROTOCOL_CHECKS', 'Name each actual regression command');
  const artifacts = new ArtifactStore(dataDir),
    startedAt = Date.now();
  try {
    const buildHash = evaluationBuild(artifacts, input.cwd);
    const checks: ProtocolRun['checks'] = [];
    for (const check of input.checks) {
      const result = await new Promise<{
        exitCode: number | null;
        signal: string | null;
        output: string;
      }>((accept, reject) => {
        const child = spawn(check.command, check.args, {
          cwd: input.cwd,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const chunks: Buffer[] = [];
        let bytes = 0;
        const append = (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= 16 * 1024 * 1024) chunks.push(chunk);
          else child.kill();
        };
        child.stdout.on('data', append);
        child.stderr.on('data', append);
        child.once('error', reject);
        child.once('close', (exitCode, signal) =>
          accept({
            exitCode: bytes > 16 * 1024 * 1024 ? 1 : exitCode,
            signal,
            output: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
      checks.push({
        ...check,
        exitCode: result.exitCode,
        signal: result.signal,
        outputHash: artifacts.put(result.output).hash,
      });
      if (evaluationBuild(artifacts, input.cwd) !== buildHash)
        throw new HoraeError(
          'EVAL_PROTOCOL_BUILD_CHANGED',
          'Runtime build changed while protocol checks were running',
        );
    }
    const record: ProtocolRun = {
      kind: 'executed-protocol-v1',
      buildHash,
      checks,
      startedAt,
      finishedAt: Date.now(),
    };
    const hash = artifacts.put(canonicalJson(record)).hash;
    const store = openStore(dataDir);
    const owner = randomUUID();
    let epoch: number | undefined;
    try {
      epoch = store.claimOwner(owner, Date.now(), 60000);
      store.putRecord('evaluation-protocol', hash, record);
    } finally {
      if (epoch !== undefined) store.releaseOwner(owner, epoch);
      store.close();
    }
    return { hash, record };
  } finally {
    artifacts.close();
  }
}
export function protocolVerified(
  store: Store,
  artifacts: ArtifactStore,
  hash: string,
  buildHash: string,
  requiredChecks: string[],
) {
  const record = store.getRecord<ProtocolRun>('evaluation-protocol', hash);
  if (
    !record ||
    canonicalJson(record) !== artifacts.read(hash).toString('utf8') ||
    record.kind !== 'executed-protocol-v1' ||
    record.buildHash !== buildHash ||
    !requiredChecks.length
  )
    return false;
  artifacts.read(buildHash);
  for (const check of record.checks) artifacts.read(check.outputHash);
  return (
    requiredChecks.every((name) =>
      record.checks.some((c) => c.name === name && c.exitCode === 0 && c.signal === null),
    ) && record.checks.every((c) => c.exitCode === 0 && c.signal === null)
  );
}
