import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import {
  PERMISSION_STATE_KIND,
  PermissionAuthority,
} from '../packages/kernel/src/permission-state.js';
import type { Task } from '../packages/contracts/src/index.js';

const opened: { store: Store; directory: string }[] = [];

function open(): { store: Store; authority: PermissionAuthority } {
  const directory = mkdtempSync(join(tmpdir(), 'horae-permission-'));
  const store = new Store(directory);
  opened.push({ store, directory });
  const authority = new PermissionAuthority(store, {
    task: (id) => ({ id, revision: 1 }) as Task,
    grantedRoots: (taskId) => (taskId === 'with-root' ? ['C:\\work\\proj'] : []),
    protectedPaths: () => ['C:\\appdata\\horae'],
  });
  return { store, authority };
}

afterEach(() => {
  for (const { store, directory } of opened.splice(0)) {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

/** HoraeError carries the machine-readable code on `.code`, not in the message. */
function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? '';
  }
  return '';
}

describe('permission state', () => {
  it('starts on 请求批准 without writing a record', () => {
    const { authority, store } = open();
    const view = authority.read({ taskId: 'task-a' });
    expect(view.mode).toBe('ask');
    expect(view.preset).toBe('ask');
    expect(view.sandbox).toBe('workspace-write');
    expect(view.approval).toBe('ask');
    expect(view.revision).toBe(0);
    // Reporting `partial` is the honest answer for process-level rules.
    expect(view.enforcement).toBe('partial');
    expect(store.getRecord(PERMISSION_STATE_KIND, 'task-a')).toBeUndefined();
  });

  it('switches to 帮我批准 and records exactly one change', () => {
    const { authority, store } = open();
    const next = authority.set({ taskId: 'task-a', expectedRevision: 0, mode: 'auto' });
    expect(next.mode).toBe('auto');
    expect(next.sandbox).toBe('danger-full-access');
    expect(next.approval).toBe('auto');
    expect(next.revision).toBe(1);
    const events = store
      .events('task-a')
      .filter((event) => event.type === 'PermissionStateChanged');
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ from: { mode: 'ask' }, to: { mode: 'auto' } });
  });

  it('requires an explicit confirmation before 完全访问权限', () => {
    const { authority } = open();
    expect(
      codeOf(() =>
        authority.set({ taskId: 'task-a', expectedRevision: 0, mode: 'full', confirmed: false }),
      ),
    ).toBe('PERMISSION_CONFIRMATION_REQUIRED');
    const confirmed = authority.set({
      taskId: 'task-a',
      expectedRevision: 0,
      mode: 'full',
      confirmed: true,
    });
    expect(confirmed.mode).toBe('full');
    expect(confirmed.approval).toBe('never');
    expect(confirmed.requiresConfirmation).toBe(false);
  });

  it('writes nothing when the requested mode already holds', () => {
    const { authority, store } = open();
    const first = authority.set({ taskId: 'task-a', expectedRevision: 0, mode: 'auto' });
    const again = authority.set({
      taskId: 'task-a',
      expectedRevision: first.revision,
      mode: 'auto',
    });
    expect(again.revision).toBe(first.revision);
    expect(
      store.events('task-a').filter((event) => event.type === 'PermissionStateChanged'),
    ).toHaveLength(1);
  });

  it('refuses to change the mode from a stale revision', () => {
    const { authority } = open();
    authority.set({ taskId: 'task-a', expectedRevision: 0, mode: 'auto' });
    expect(
      codeOf(() => authority.set({ taskId: 'task-a', expectedRevision: 0, mode: 'ask' })),
    ).toBe('VERSION_CONFLICT');
  });

  it('maps legacy knob records to the nearest of the three states without rewriting them', () => {
    const { authority, store } = open();
    store.putRecord(PERMISSION_STATE_KIND, 'legacy-auto', {
      taskId: 'legacy-auto',
      sandbox: 'danger-full-access',
      approval: 'ask',
      revision: 4,
      updatedAt: '',
      dangerAcknowledgedAt: null,
    });
    store.putRecord(PERMISSION_STATE_KIND, 'legacy-readonly', {
      taskId: 'legacy-readonly',
      sandbox: 'read-only',
      approval: 'ask',
      revision: 2,
      updatedAt: '',
      dangerAcknowledgedAt: null,
    });
    expect(authority.read({ taskId: 'legacy-auto' }).mode).toBe('auto');
    expect(authority.read({ taskId: 'legacy-readonly' }).mode).toBe('ask');
    // Reading is not a migration: the record keeps its original shape.
    expect(
      store.getRecord<{ mode?: string }>(PERMISSION_STATE_KIND, 'legacy-auto')?.mode,
    ).toBeUndefined();
  });

  it('reports the granted root and the protected list so the page can show them', () => {
    const { authority } = open();
    const withRoot = authority.read({ taskId: 'with-root' });
    expect(withRoot.policy.workspaceRoot).toBe('C:\\work\\proj');
    expect(withRoot.policy.extraRoots).toEqual([]);
    expect(authority.read({ taskId: 'no-root' }).policy.workspaceRoot).toBeNull();
    expect(withRoot.protectedPaths.length).toBeGreaterThan(0);
    expect(withRoot.protectedPaths.length).toBeLessThanOrEqual(64);
  });

  it('keeps the frozen mode per task, so one session cannot re-scope another', () => {
    const { authority } = open();
    authority.set({ taskId: 'task-a', expectedRevision: 0, mode: 'auto' });
    expect(authority.read({ taskId: 'task-a' }).mode).toBe('auto');
    expect(authority.read({ taskId: 'task-b' }).mode).toBe('ask');
  });

  it('builds the resolver context from the mode and granted roots', () => {
    const { authority } = open();
    expect(authority.context('with-root')).toMatchObject({
      mode: 'workspace-write',
      approval: 'ask',
      roots: ['C:\\work\\proj'],
    });
    authority.set({ taskId: 'with-root', expectedRevision: 0, mode: 'auto' });
    expect(authority.context('with-root')).toMatchObject({
      mode: 'danger-full-access',
      approval: 'auto',
    });
    authority.set({ taskId: 'with-root', expectedRevision: 1, mode: 'full', confirmed: true });
    expect(authority.context('with-root')).toMatchObject({
      mode: 'danger-full-access',
      approval: 'never',
    });
  });
});
