import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { HostExecAuthority } from '../packages/kernel/src/host-exec-state.js';
import { HostExecRunner } from '../packages/kernel/src/host-exec-runner.js';
import { hostExecEnvironment } from '../packages/contracts/src/host-exec.js';

const opened = new Set<{ store: Store; directory: string }>();

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-host-run-'));
  const store = new Store(directory);
  opened.add({ store, directory });
  const artifacts = new ArtifactStore(directory);
  const authority = new HostExecAuthority(store);
  const env = hostExecEnvironment(process.env, {
    PATH: dirname(process.execPath) + ';' + (process.env.PATH ?? ''),
  });
  const runner = new HostExecRunner(authority, artifacts, {
    projectRoot: process.cwd(),
    allowlist: { version: 1, executables: ['node'] },
    env,
  });
  return { store, artifacts, authority, runner };
}

afterEach(() => {
  for (const handle of opened) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true });
  }
  opened.clear();
});

const base = { taskId: 'task-1', ownerEpoch: 1 };

describe('host execution runner', () => {
  it('runs an allowlisted command and stores its output as an artifact', async () => {
    const { runner, artifacts, authority } = open();
    const record = await runner.run({
      ...base,
      operationId: 'op-ok',
      call: { argv: ['node', '-e', "process.stdout.write('hello-artifact')"], cwd: '' },
    });
    expect(record.status).toBe('EXITED');
    expect(record.exitCode).toBe(0);
    expect(record.startedAt).not.toBeNull();
    expect(record.endedAt).not.toBeNull();
    expect(record.stdoutArtifact).toMatch(/^[a-f0-9]{64}$/);
    expect(artifacts.read(record.stdoutArtifact as string).toString('utf8')).toBe('hello-artifact');
    expect(authority.list('task-1')).toHaveLength(1);
  });

  it('records a failing exit code without pretending success', async () => {
    const { runner } = open();
    const record = await runner.run({
      ...base,
      operationId: 'op-fail',
      call: { argv: ['node', '-e', 'process.exit(2)'], cwd: '' },
    });
    expect(record.status).toBe('FAILED');
    expect(record.exitCode).toBe(2);
  });

  it('cancels a command that exceeds its timeout', async () => {
    const { runner } = open();
    const record = await runner.run({
      ...base,
      operationId: 'op-slow',
      call: { argv: ['node', '-e', 'setTimeout(() => {}, 60000)'], cwd: '', timeoutMs: 1_000 },
    });
    expect(record.status).toBe('CANCELLED');
    expect(record.reason).toBe('timeout');
  });

  it('refuses a command outside the allowlist before admitting it', async () => {
    const { runner, authority } = open();
    await expect(
      runner.run({
        ...base,
        operationId: 'op-denied',
        call: { argv: ['powershell', '-c', 'ls'], cwd: '' },
      }),
    ).rejects.toThrowError(/allowlist/);
    expect(authority.list('task-1')).toHaveLength(0);
  });

  it('replays the same operation without running it twice', async () => {
    const { runner, authority } = open();
    const call = { argv: ['node', '-e', "process.stdout.write('once')"], cwd: '' };
    const first = await runner.run({ ...base, operationId: 'op-replay', call });
    const second = await runner.run({ ...base, operationId: 'op-replay', call });
    expect(second.id).toBe(first.id);
    expect(second.status).toBe('EXITED');
    expect(authority.list('task-1')).toHaveLength(1);
  });
});
