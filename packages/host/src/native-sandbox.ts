import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { access, realpath } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { runHostProcess, type HostProcessOutcome, type HostProcessPlan } from './process.js';
import { windowsNativeSandbox } from './windows-native-sandbox.js';

export interface NativeSandboxScope {
  directory: string;
  workspace: string;
  temporary: string;
  runtime: string;
  writable: boolean;
}
export interface NativeSandbox {
  mechanism: 'appcontainer' | 'bubblewrap' | 'seatbelt';
  run(
    plan: HostProcessPlan,
    signal?: AbortSignal,
  ): Promise<{ outcome: HostProcessOutcome; launched: boolean }>;
  close(): Promise<void>;
}

export async function nativeExecutable(name: string): Promise<string> {
  const filename = process.platform === 'win32' && !/\.[a-z]+$/i.test(name) ? name + '.exe' : name;
  const candidates = isAbsolute(filename)
    ? [filename]
    : /[\\/]/.test(filename)
      ? []
      : [
          ...(process.env.PATH ?? '')
            .split(delimiter)
            .filter(isAbsolute)
            .map((dir) => join(dir, filename)),
        ];
  if (name === 'node') candidates.unshift(process.execPath);
  for (const candidate of candidates) {
    if (
      await access(candidate, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return realpath(candidate);
  }
  throw new Error('NATIVE_SANDBOX_EXECUTABLE_UNAVAILABLE');
}

const MAC_POLICY = `
(version 1)
(deny default)
(allow process-exec)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(allow file-read* (subpath "/System") (subpath "/usr/lib") (subpath "/usr/bin") (subpath "/bin")
  (literal "/dev/null") (literal "/dev/urandom") (literal (param "PROGRAM"))
  (subpath (param "WORKSPACE")) (subpath (param "TEMP")))
(allow file-write* (literal "/dev/null") (subpath (param "TEMP")))`;

function posixProof(exe: string, args: readonly string[]) {
  const marker = 'horae-sandbox-' + randomBytes(16).toString('hex') + '\n';
  return {
    argv: [
      '/bin/sh',
      '-c',
      'printf "%s" "$1"; shift; exec "$@"',
      'horae-sandbox',
      marker,
      exe,
      ...args,
    ],
    bytes: Buffer.byteLength(marker),
    confirm(outcome: HostProcessOutcome) {
      const launched = outcome.stdout.startsWith(marker);
      if (!launched) return { outcome, launched };
      return {
        launched,
        outcome: {
          ...outcome,
          stdout: outcome.stdout.slice(marker.length),
          bytes: outcome.bytes - Buffer.byteLength(marker),
        },
      };
    },
  };
}

export async function prepareNativeSandbox(scope: NativeSandboxScope): Promise<NativeSandbox> {
  if (process.platform === 'win32') return windowsNativeSandbox(scope);
  if (process.platform === 'darwin') {
    const sandbox = await nativeExecutable('/usr/bin/sandbox-exec');
    const policy =
      MAC_POLICY + (scope.writable ? '\n(allow file-write* (subpath (param "WORKSPACE")))' : '');
    return {
      mechanism: 'seatbelt',
      close: async () => {},
      async run(plan, signal) {
        const proof = posixProof(plan.exe, plan.argv.slice(1));
        const args = [
          '-D',
          `WORKSPACE=${scope.workspace}`,
          '-D',
          `TEMP=${scope.temporary}`,
          '-D',
          `PROGRAM=${plan.exe}`,
          '-p',
          policy,
          '--',
          ...proof.argv,
        ];
        const outcome = await runHostProcess(
          {
            ...plan,
            exe: sandbox,
            argv: [sandbox, ...args],
            maxOutputBytes: plan.maxOutputBytes + proof.bytes,
            env: { TMPDIR: scope.temporary, PATH: '/usr/bin:/bin' },
          },
          signal ? { signal } : {},
        );
        return proof.confirm(outcome);
      },
    };
  }
  if (process.platform === 'linux') {
    const bwrap = await nativeExecutable('/usr/bin/bwrap');
    const binds = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ld.so.cache'].flatMap(
      (path) => ['--ro-bind-try', path, path],
    );
    return {
      mechanism: 'bubblewrap',
      close: async () => {},
      async run(plan, signal) {
        const tool = '/horae/bin/' + basename(plan.exe);
        const proof = posixProof(tool, plan.argv.slice(1));
        const cwd = ['/work', relative(scope.workspace, plan.cwd).split(sep).join('/')]
          .filter(Boolean)
          .join('/');
        const args = [
          '--unshare-user',
          '--unshare-pid',
          '--unshare-net',
          '--unshare-ipc',
          '--unshare-uts',
          '--disable-userns',
          '--die-with-parent',
          '--new-session',
          '--cap-drop',
          'ALL',
          '--clearenv',
          ...binds,
          '--dev',
          '/dev',
          '--proc',
          '/proc',
          '--tmpfs',
          '/tmp',
          '--dir',
          '/horae/bin',
          '--ro-bind',
          plan.exe,
          tool,
          scope.writable ? '--bind' : '--ro-bind',
          scope.workspace,
          '/work',
          '--chdir',
          cwd,
          '--setenv',
          'PATH',
          '/horae/bin:/usr/bin:/bin',
          '--setenv',
          'TMPDIR',
          '/tmp',
          '--',
          ...proof.argv,
        ];
        const outcome = await runHostProcess(
          {
            ...plan,
            exe: bwrap,
            argv: [bwrap, ...args],
            maxOutputBytes: plan.maxOutputBytes + proof.bytes,
            env: {},
          },
          signal ? { signal } : {},
        );
        return proof.confirm(outcome);
      },
    };
  }
  throw new Error('NATIVE_SANDBOX_UNAVAILABLE');
}
