import { randomBytes } from 'node:crypto';
import { copyFile, readFile, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';
import { hostCapabilities } from './index.js';
import { runHostProcess, type HostProcessPlan } from './process.js';
import type { NativeSandboxScope } from './native-sandbox.js';

const MARKER = 'appcontainer-job-v1';

function packet(command: string, ...words: string[]): Buffer {
  const fields = words.flatMap((value) => {
    if (!value || value.length > 32_760) throw new Error('INVALID_SANDBOX_ARGUMENT');
    const size = Buffer.alloc(2);
    size.writeUInt16LE(value.length);
    return [size, Buffer.from(value, 'utf16le')];
  });
  return Buffer.concat([Buffer.from(command), ...fields]);
}

// Mirrors the documented CommandLineToArgvW quoting rules without invoking a shell.
function quote(argument: string): string {
  if (argument && !/["\s]/u.test(argument)) return argument;
  return '"' + argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

export async function windowsNativeSandbox(scope: NativeSandboxScope) {
  const override = process.env.HORAE_NATIVE_SANDBOX_HELPER;
  const setup = hostCapabilities(override ? { helperPath: override } : {});
  const systemRoot = process.env.SystemRoot;
  if (!setup.available || !systemRoot) throw new Error('NATIVE_SANDBOX_UNAVAILABLE');
  const helper = setup.helperPath;
  const system = join(systemRoot, 'System32');
  const icacls = join(system, 'icacls.exe');
  const name = 'HoraeSBox' + randomBytes(16).toString('hex');
  const environment = { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: system };
  const launcherEnvironment = Object.fromEntries(
    [
      'LOCALAPPDATA',
      'APPDATA',
      'USERPROFILE',
      'HOMEDRIVE',
      'HOMEPATH',
      'SystemDrive',
      'ProgramData',
    ].flatMap((key) => {
      const value = process.env[key];
      return value ? [[key, value]] : [];
    }),
  );
  const invoke = (exe: string, argv: string[], stdin: Buffer | null = null) =>
    runHostProcess({
      exe,
      argv: [exe, ...argv],
      cwd: scope.directory,
      env: { ...launcherEnvironment, ...environment },
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
      stdin,
    });
  const derived = await invoke(helper, [], packet('X', name));
  const sid = derived.stdout.trim();
  if (derived.exitCode !== 0 || !/^S-1-15-2(?:-\d+){7,12}$/.test(sid))
    throw new Error('NATIVE_SANDBOX_IDENTITY_FAILED');
  const acl = async (path: string, ...args: string[]) => {
    const result = await invoke(icacls, [path, ...args]);
    if (result.exitCode !== 0)
      throw new Error('NATIVE_SANDBOX_ACL_FAILED', {
        cause: { step: args[0], exitCode: result.exitCode, stderr: result.stderr },
      });
  };
  await acl(scope.directory, '/grant', `*${sid}:(RX)`);
  await acl(scope.workspace, '/grant', `*${sid}:(OI)(CI)${scope.writable ? 'M' : 'RX'}`);
  await acl(scope.temporary, '/grant', `*${sid}:(OI)(CI)M`);
  await acl(scope.runtime, '/grant', `*${sid}:(OI)(CI)RX`);
  await acl(scope.temporary, '/setintegritylevel', '(OI)(CI)L');
  if (scope.writable) await acl(scope.workspace, '/setintegritylevel', '(OI)(CI)L');
  return {
    mechanism: 'appcontainer' as const,
    async run(plan: HostProcessPlan, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const marker = join(
        scope.directory,
        'native-launch-proof-' + randomBytes(12).toString('hex'),
      );
      const original = await stat(plan.exe);
      if (!original.isFile() || original.size > 256 * 1024 * 1024 || !/\.exe$/i.test(plan.exe))
        throw new Error('NATIVE_SANDBOX_EXECUTABLE_UNSUPPORTED');
      const exe = join(scope.runtime, basename(plan.exe));
      await copyFile(plan.exe, exe);
      const command = [exe, ...plan.argv.slice(1)].map(quote).join(' ');
      const child = {
        ...launcherEnvironment,
        ...environment,
        PATH: dirname(exe) + delimiter + system,
        TEMP: scope.temporary,
        TMP: scope.temporary,
      };
      const block =
        Object.entries(child)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => `${key}=${value}`)
          .join('\0') + '\0\0';
      const stdin = Buffer.concat([
        packet('Y', name, exe, command, marker, block),
        Buffer.from(plan.stdin ?? ''),
      ]);
      signal?.throwIfAborted();
      const outcome = await runHostProcess(
        {
          ...plan,
          exe: helper,
          argv: [helper],
          stdin,
          env: child,
        },
        signal ? { signal } : {},
      );
      const launched = await readFile(marker, 'ascii').then(
        (text) => text === MARKER,
        () => false,
      );
      return { outcome, launched };
    },
    async close() {
      await invoke(helper, [], packet('Z', name));
    },
  };
}
