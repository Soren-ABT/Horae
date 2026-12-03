import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { HoraeError, canonicalJson } from '../../contracts/src/index.js';
import type { LocationBackend } from '../../contracts/src/execution-location.js';
import { remoteController } from './remote-controller.js';

const outLimit = 48 * 1024 * 1024;
export type NativeLocation = Extract<LocationBackend, { kind: 'ssh' | 'wsl' }>;
type Request = Record<string, unknown> & { action: string };
export interface RemoteConnection {
  call(request: Request): Promise<Buffer>;
  close(): Promise<void>;
}
export interface CloudMachine {
  id: string;
  upload(path: string, content: Buffer): Promise<void>;
  download(path: string): Promise<Buffer | null>;
  execute(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  delete(): Promise<void>;
}
export interface CloudDriver {
  probe(): Promise<void>;
  create(name: string, timeoutMs: number, stamp: string): Promise<CloudMachine>;
  get(name: string, stamp: string): Promise<CloudMachine | null>;
  close?(): Promise<void>;
}
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const remoteError = (code: string) => new HoraeError(code, code);
export const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

function processResult(code: number | null, stdout: Buffer, stderr: string): Buffer {
  if (code !== 0) {
    const reason = /(?:^|\n)HORAE_REMOTE:(REMOTE_[A-Z0-9_]{1,60})\r?$/mu.exec(
      stderr.replaceAll('\0', ''),
    )?.[1];
    throw remoteError(code === 70 && reason ? reason : 'REMOTE_TRANSPORT_UNAVAILABLE');
  }
  if (stdout.length > outLimit) throw remoteError('REMOTE_RESPONSE_LIMIT');
  return stdout;
}

function runLocal(command: string, argv: string[], input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, {
      windowsHide: true,
      stdio: 'pipe',
      signal: AbortSignal.timeout(40_000),
    });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let size = 0;
    let errorsSize = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > outLimit) {
        child.kill();
        reject(remoteError('REMOTE_RESPONSE_LIMIT'));
        return;
      }
      output.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errorsSize += chunk.length;
      if (errorsSize <= 2048) errors.push(chunk);
    });
    child.on('error', () => reject(remoteError('REMOTE_TRANSPORT_UNAVAILABLE')));
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      if (size > outLimit) return;
      try {
        resolve(
          processResult(code, Buffer.concat(output, size), Buffer.concat(errors).toString('utf8')),
        );
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(input);
  });
}

export function openNativeLocation(backend: NativeLocation, namespace: string): RemoteConnection {
  const worker = ['python3', '-c', remoteController, 'stream'];
  let executable: string;
  let argv: string[];
  if (backend.kind === 'wsl') {
    if (process.platform !== 'win32') throw remoteError('WSL_HOST_UNAVAILABLE');
    executable = 'wsl.exe';
    argv = ['--distribution', backend.distribution, '--user', backend.user, '--exec', ...worker];
  } else {
    const { identityFile, knownHostsFile } = backend;
    if (!isAbsolute(identityFile) || !isAbsolute(knownHostsFile))
      throw remoteError('SSH_ABSOLUTE_CREDENTIAL_PATHS_REQUIRED');
    executable = 'ssh';
    argv = [
      '-F',
      process.platform === 'win32' ? 'NUL' : '/dev/null',
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=8',
      '-o',
      'ConnectionAttempts=1',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'GlobalKnownHostsFile=none',
      '-o',
      `UserKnownHostsFile="${knownHostsFile.replaceAll('\\', '/')}"`,
      '-i',
      identityFile,
      '-p',
      String(backend.port),
      '-l',
      backend.user,
      '--',
      backend.host,
      worker.map(shellQuote).join(' '),
    ];
  }
  return {
    call: (request) =>
      runLocal(
        executable,
        argv,
        Buffer.from(
          canonicalJson({
            ...request,
            native: true,
            root: backend.root,
            spool: backend.spool + '/' + namespace,
          }),
        ),
      ),
    close: () => Promise.resolve(),
  };
}

export function openCloudLocation(machine: CloudMachine): RemoteConnection {
  return {
    async call(request) {
      const input = Buffer.from(
        canonicalJson({ ...request, native: false, root: '/tmp', spool: '/tmp/horae-jobs' }),
      );
      const unique = randomUUID();
      const path = '/tmp/horae-command-' + unique;
      const collected = request.action === 'collect' ? path + '.out' : '';
      if (input.length <= 3072) {
        const result = await machine.execute([
          'python3',
          '-c',
          remoteController,
          'inline',
          input.toString('base64'),
          collected,
        ]);
        processResult(result.code, Buffer.from(result.stdout), result.stderr);
        if (!collected) return Buffer.from(result.stdout);
      } else {
        await machine.upload(path, input);
        const result = await machine.execute([
          'python3',
          '-c',
          remoteController,
          'file',
          path,
          sha256(input),
          collected,
        ]);
        processResult(result.code, Buffer.from(result.stdout), result.stderr);
        if (!collected) return Buffer.from(result.stdout);
      }
      try {
        const data = await machine.download(collected);
        if (!data || data.length > outLimit) throw remoteError('REMOTE_RESPONSE_LIMIT');
        return data;
      } finally {
        await machine.execute(['rm', '-f', '--', collected]).catch(() => {});
      }
    },
    close: () => machine.delete(),
  };
}
