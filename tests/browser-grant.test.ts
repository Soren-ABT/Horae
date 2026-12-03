import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import { BrowserGrantAuthority } from '../packages/kernel/src/browser-state.js';

const opened = new Set<{ store: Store; directory: string }>();

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-browser-grant-'));
  const store = new Store(directory);
  opened.add({ store, directory });
  return { store, authority: new BrowserGrantAuthority(store) };
}

afterEach(() => {
  for (const handle of opened) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true });
  }
  opened.clear();
});

describe('browser grant authority', () => {
  it('adds exact origins and keeps them per task', () => {
    const { authority } = open();
    const task = { id: 'task-1', authorizationVersion: 1 };
    expect(authority.origins(task)).toEqual([]);
    expect(authority.allow(task, 'https://example.com')).toEqual(['https://example.com']);
    expect(authority.allow(task, 'https://example.com')).toEqual(['https://example.com']);
    expect(authority.allow(task, 'https://other.example')).toEqual([
      'https://example.com',
      'https://other.example',
    ]);
    expect(authority.origins({ id: 'task-2', authorizationVersion: 1 })).toEqual([]);
  });

  it('invalidates the grant when the authorization version changes', () => {
    const { authority } = open();
    authority.allow({ id: 'task-1', authorizationVersion: 1 }, 'https://example.com');
    expect(authority.origins({ id: 'task-1', authorizationVersion: 2 })).toEqual([]);
    const refreshed = authority.allow(
      { id: 'task-1', authorizationVersion: 2 },
      'https://next.example',
    );
    expect(refreshed).toEqual(['https://next.example']);
  });

  it('revokes without deleting the audit record', () => {
    const { authority } = open();
    authority.allow({ id: 'task-1', authorizationVersion: 1 }, 'https://example.com');
    authority.revoke('task-1', 1);
    expect(authority.origins({ id: 'task-1', authorizationVersion: 1 })).toEqual([]);
    expect(authority.get('task-1')?.state).toBe('REVOKED');
  });

  it('refuses more than sixty-four origins', () => {
    const { authority } = open();
    for (let index = 0; index < 64; index++)
      authority.allow({ id: 'task-1', authorizationVersion: 1 }, 'https://e' + index + '.example');
    expect(() =>
      authority.allow({ id: 'task-1', authorizationVersion: 1 }, 'https://overflow.example'),
    ).toThrow(/BROWSER_ORIGIN_LIMIT/);
  });
});
