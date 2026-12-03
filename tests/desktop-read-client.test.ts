import { describe, expect, it, vi } from 'vitest';
import { DesktopReadClient } from '../apps/desktop/src/renderer/desktop-read-client.js';
import type { DesktopReadResult } from '../packages/contracts/src/desktop-read.js';

const h1 = '1'.repeat(64),
  h2 = '2'.repeat(64);
function page(hash = h1, name: string | null = 'Project'): DesktopReadResult {
  const project = {
    id: name ?? 'project',
    name: name ?? 'Project',
    revision: 1,
    roots: [],
    primaryRootId: null,
    createdAt: '2026-11-11T00:00:00Z',
    updatedAt: '2026-11-11T00:00:00Z',
    deletedAt: null,
  };
  return {
    configurationHash: hash,
    navigation: {
      conversations: [],
      ...(name === null
        ? { projects: null, presets: null, preferences: null }
        : {
            projects: [project],
            presets: [],
            preferences: { revision: 1, defaultPresetId: null },
          }),
    },
    total: 0,
    nextCursor: null,
    taskStatuses: {},
    selectedConversation: null,
    view: null,
    eventCursor: 0,
    completions: [],
    bootstrap: {
      backend: 'native-pipe',
      notice: '',
      connectionCount: 0,
      runtime: { node: 'fixture', sqlite: 'fixture', protocolVersion: 1, ownerEpoch: 1 },
      capabilities: {
        modelExecution: false,
        codeExecution: false,
        ultra: false,
        background: true,
        credentials: false,
      },
    },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('confirmed desktop directory client', () => {
  it('opts into the additive seek cursor while preserving legacy replies', async () => {
    const response = page();
    response.nextCursor = { catalogHash: h1, offset: 20 };
    response.seekCursor = {
      ...response.nextCursor,
      anchor: { pinned: 0, sortAt: '2026-11-11T00:00:00Z', taskId: 'task-20' },
    };
    const readDesktop = vi
      .fn()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({ ...response, seekCursor: undefined });
    const client = new DesktopReadClient({ readDesktop });
    expect((await client.read({})).page.nextCursor).toEqual(response.seekCursor);
    expect((await client.read({})).page.nextCursor).toEqual(response.nextCursor);
  });
  it('advertises only a confirmed hash and reuses its directory in compact replies', async () => {
    const readDesktop = vi.fn().mockResolvedValueOnce(page()).mockResolvedValueOnce(page(h1, null));
    const client = new DesktopReadClient({ readDesktop });
    const first = await client.read({ taskId: 'first' }),
      second = await client.read({ taskId: 'second' });
    expect(readDesktop.mock.calls[0]![0]).toEqual({ taskId: 'first' });
    expect(readDesktop.mock.calls[1]![0]).toEqual({ taskId: 'second', knownConfigurationHash: h1 });
    expect(second.page.navigation.projects).toBe(first.page.navigation.projects);
    expect(second.input).toEqual({ taskId: 'second' });
  });

  it('does not cache failed requests and preserves the last confirmed directory', async () => {
    const readDesktop = vi
      .fn()
      .mockRejectedValueOnce(Error('first failed'))
      .mockResolvedValueOnce(page())
      .mockRejectedValueOnce(Error('read failed'))
      .mockResolvedValueOnce(page(h1, null));
    const client = new DesktopReadClient({ readDesktop });
    await expect(client.read({})).rejects.toThrow('first failed');
    await client.read({});
    expect(readDesktop.mock.calls[1]![0]).not.toHaveProperty('knownConfigurationHash');
    await expect(client.read({})).rejects.toThrow('read failed');
    expect((await client.read({})).page.navigation.projects[0]?.name).toBe('Project');
    expect(readDesktop.mock.calls[3]![0]).toEqual({ knownConfigurationHash: h1 });
  });

  it('replaces the directory after mutation or actor replacement', async () => {
    const readDesktop = vi
      .fn()
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page(h2, 'New'))
      .mockResolvedValueOnce(page(h2, null));
    const client = new DesktopReadClient({ readDesktop });
    await client.read({});
    expect((await client.read({})).page.navigation.projects[0]?.name).toBe('New');
    expect((await client.read({})).page.navigation.projects[0]?.name).toBe('New');
    expect(readDesktop.mock.calls[2]![0]).toEqual({ knownConfigurationHash: h2 });
  });

  it('hydrates a late compact reply using its original directory without regressing a newer confirmation', async () => {
    const old = deferred<DesktopReadResult>(),
      newer = deferred<DesktopReadResult>();
    const readDesktop = vi
      .fn()
      .mockResolvedValueOnce(page())
      .mockImplementationOnce(() => old.promise)
      .mockImplementationOnce(() => newer.promise)
      .mockResolvedValueOnce(page(h2, null));
    const client = new DesktopReadClient({ readDesktop });
    await client.read({});
    const before = client.read({ taskId: 'before' }),
      after = client.read({ taskId: 'after' });
    newer.resolve(page(h2, 'New'));
    await after;
    old.resolve(page(h1, null));
    expect((await before).page.navigation.projects[0]?.name).toBe('Project');
    expect((await client.read({})).page.navigation.projects[0]?.name).toBe('New');
    expect(readDesktop.mock.calls[3]![0]).toEqual({ knownConfigurationHash: h2 });
  });

  it('retains the input scope when retrying an expired navigation cursor', async () => {
    const readDesktop = vi
      .fn()
      .mockResolvedValueOnce(page())
      .mockRejectedValueOnce(
        Object.assign(Error('changed'), { code: 'DESKTOP_NAVIGATION_CHANGED' }),
      )
      .mockResolvedValueOnce(page(h1, null));
    const client = new DesktopReadClient({ readDesktop });
    await client.read({});
    const input = {
      taskId: 'task',
      cursor: { catalogHash: '3'.repeat(64), offset: 20 },
      afterEvent: 4,
    };
    const result = await client.read(input);
    expect(result.input).toEqual(input);
    expect(result.reset).toBe(true);
    expect(readDesktop.mock.calls[2]![0]).toEqual({
      taskId: 'task',
      afterEvent: 4,
      knownConfigurationHash: h1,
    });
  });

  it('recovers an unconfirmed compact reply by requesting a full directory once', async () => {
    const readDesktop = vi
      .fn()
      .mockResolvedValueOnce(page(h1, null))
      .mockResolvedValueOnce(page(h2, 'Recovered'));
    const client = new DesktopReadClient({ readDesktop });
    expect((await client.read({})).page.navigation.projects[0]?.name).toBe('Recovered');
    expect(readDesktop).toHaveBeenCalledTimes(2);
    expect(readDesktop.mock.calls[1]![0]).not.toHaveProperty('knownConfigurationHash');
  });

  it('fails instead of silently accepting an unconfirmed empty directory', async () => {
    const readDesktop = vi.fn().mockResolvedValue(page(h1, null));
    await expect(new DesktopReadClient({ readDesktop }).read({})).rejects.toThrow(
      'DESKTOP_CONFIGURATION_MISSING',
    );
    expect(readDesktop).toHaveBeenCalledTimes(2);
  });
});
