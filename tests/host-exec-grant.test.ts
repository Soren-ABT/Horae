import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import {
  readHostExecGrant,
  revokeHostExecGrant,
  validateHostRoot,
  writeHostExecGrant,
} from '../packages/kernel/src/host-exec-grant.js';

const opened = new Set<{ store: Store; directory: string }>();

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-host-grant-'));
  const store = new Store(directory);
  opened.add({ store, directory });
  return { store, directory };
}

afterEach(() => {
  for (const handle of opened) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true });
  }
  opened.clear();
});

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? 'NO_CODE';
  }
  return 'NO_ERROR';
};

describe('host execution grant', () => {
  it('accepts an existing directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'horae-root-'));
    const { directory } = open();
    try {
      expect(validateHostRoot(directory, root)).toContain(root.slice(0, 8));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a relative root', () => {
    const { directory } = open();
    expect(codeOf(() => validateHostRoot(directory, 'relative\\path'))).toBe(
      'HOST_EXEC_ROOT_INVALID',
    );
  });

  it('refuses a drive root', () => {
    const { directory } = open();
    expect(codeOf(() => validateHostRoot(directory, 'C:\\'))).toBe('HOST_EXEC_ROOT_PROTECTED');
  });

  it('refuses a missing directory', () => {
    const { directory } = open();
    expect(codeOf(() => validateHostRoot(directory, join(directory, 'missing')))).toBe(
      'HOST_EXEC_ROOT_MISSING',
    );
  });

  it('refuses the data directory itself', () => {
    const { directory } = open();
    expect(codeOf(() => validateHostRoot(directory, directory))).toBe('HOST_EXEC_ROOT_PROTECTED');
  });

  it('refuses a system directory', () => {
    const { directory } = open();
    expect(codeOf(() => validateHostRoot(directory, 'C:\\Windows'))).toBe(
      'HOST_EXEC_ROOT_PROTECTED',
    );
  });

  it('stores, reads and revokes a grant', () => {
    const { store, directory } = open();
    expect(readHostExecGrant(store, 'task-1')).toBeNull();
    const written = writeHostExecGrant(store, 'task-1', 'C:\\work', 3);
    expect(written.state).toBe('ACTIVE');
    expect(readHostExecGrant(store, 'task-1')?.authorizationVersion).toBe(3);
    const revoked = revokeHostExecGrant(store, 'task-1', 4);
    expect(revoked.state).toBe('REVOKED');
    expect(revoked.authorizationVersion).toBe(4);
    expect(codeOf(() => revokeHostExecGrant(store, 'task-missing', 1))).toBe(
      'HOST_EXEC_NOT_GRANTED',
    );
    expect(directory.length).toBeGreaterThan(0);
  });
});
