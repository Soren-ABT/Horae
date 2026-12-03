import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import { HostExecAuthority } from '../packages/kernel/src/host-exec-state.js';

const opens = new Set<{ store: Store; directory: string }>();

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-host-exec-'));
  const store = new Store(directory);
  const handle = { store, directory };
  opens.add(handle);
  return handle;
}

afterEach(() => {
  for (const handle of opens) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true });
  }
  opens.clear();
});

const at = (second: number) => new Date(Date.UTC(2026, 10, 7, 0, 0, second)).toISOString();
const admission = {
  taskId: 'task-a',
  ownerEpoch: 1,
  operationId: 'op-1',
  argv: ['git', 'status'],
  cwd: 'C:\\work',
  at: at(0),
};

describe('host execution state', () => {
  it('admits once per operation and keeps the argv binding', () => {
    const { store } = open();
    const authority = new HostExecAuthority(store);
    const first = authority.admit(admission);
    const second = authority.admit({ ...admission, at: at(5) });
    expect(first.id).toBe('host-op-1');
    expect(second.id).toBe(first.id);
    expect(first.status).toBe('ADMITTED');
    expect(first.argvHash).toMatch(/^[a-f0-9]{64}$/);
    expect(authority.list('task-a')).toHaveLength(1);
    expect(authority.list('task-b')).toHaveLength(0);
  });

  it('records a run and its terminal outcome without losing timestamps', () => {
    const { store } = open();
    const authority = new HostExecAuthority(store);
    const admitted = authority.admit(admission);
    const running = authority.start(admitted.id, at(1));
    expect(running.status).toBe('RUNNING');
    expect(running.startedAt).toBe(at(1));
    const done = authority.finish(admitted.id, {
      status: 'EXITED',
      exitCode: 0,
      signal: null,
      stdoutArtifact: 'a'.repeat(64),
      stderrArtifact: 'b'.repeat(64),
      truncated: true,
      bytes: 120,
      at: at(2),
    });
    expect(done.status).toBe('EXITED');
    expect(done.startedAt).toBe(at(1));
    expect(done.endedAt).toBe(at(2));
    expect(done.exitCode).toBe(0);
    expect(done.truncated).toBe(true);
  });

  it('refuses to overwrite a terminal fact', () => {
    const { store } = open();
    const authority = new HostExecAuthority(store);
    const admitted = authority.admit(admission);
    authority.start(admitted.id, at(1));
    authority.finish(admitted.id, { status: 'EXITED', exitCode: 0, at: at(2) });
    expect(() => authority.finish(admitted.id, { status: 'FAILED', at: at(3) })).toThrowError(
      /Cannot move host execution/,
    );
    expect(() => authority.start(admitted.id, at(3))).toThrowError(/Cannot move host execution/);
  });

  it('cancels an admitted command before it starts', () => {
    const { store } = open();
    const authority = new HostExecAuthority(store);
    const admitted = authority.admit(admission);
    const cancelled = authority.cancel(admitted.id, at(1), 'user stop');
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.reason).toBe('user stop');
  });

  it('requires a killed process to become UNKNOWN before reconciliation', () => {
    const { store } = open();
    const authority = new HostExecAuthority(store);
    const admitted = authority.admit(admission);
    authority.start(admitted.id, at(1));
    const unknown = authority.markUnknown(admitted.id, at(2), 'owner lease lost');
    expect(unknown.status).toBe('UNKNOWN');
    const reconciled = authority.finish(admitted.id, { status: 'EXITED', exitCode: 0, at: at(3) });
    expect(reconciled.status).toBe('EXITED');
  });

  it('reports a missing record instead of inventing one', () => {
    const { store } = open();
    const authority = new HostExecAuthority(store);
    expect(() => authority.get('host-missing')).toThrowError(/missing/);
  });

  it('marks a record that never proved it started as UNKNOWN after a restart', () => {
    const { store } = open();
    const authority = new HostExecAuthority(store);
    const admitted = authority.admit(admission);
    // A crash between admitting and proving the process started used to be
    // unrecoverable: ADMITTED could not reach UNKNOWN, so the record stayed
    // ADMITTED forever and the panel polled it indefinitely.
    const unknown = authority.markUnknown(admitted.id, at(2), 'PROCESS_RESTART');
    expect(unknown.status).toBe('UNKNOWN');
    expect(unknown.reason).toBe('PROCESS_RESTART');
    expect(authority.finish(admitted.id, { status: 'CANCELLED', at: at(3) }).status).toBe(
      'CANCELLED',
    );
  });

  it('lists exactly the in-flight records a restart or a revoke has to settle', () => {
    const { store } = open();
    const authority = new HostExecAuthority(store);
    const admitted = authority.admit(admission);
    const running = authority.admit({ ...admission, taskId: 'task-b', operationId: 'op-2' });
    authority.start(running.id, at(1));
    const finished = authority.admit({ ...admission, taskId: 'task-c', operationId: 'op-3' });
    authority.start(finished.id, at(1));
    authority.finish(finished.id, { status: 'EXITED', exitCode: 0, at: at(2) });
    expect(
      authority
        .pending()
        .map((record) => record.id)
        .sort(),
    ).toEqual([admitted.id, running.id].sort());
    // Reconciling everything pending leaves nothing for the next start-up to find.
    for (const record of authority.pending())
      authority.markUnknown(record.id, at(3), 'PROCESS_RESTART');
    expect(authority.pending()).toEqual([]);
  });
});
