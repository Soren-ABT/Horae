import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { branchFixture } from './helpers/backend-branches.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import type { DesktopReadResult, DesktopReadPage } from '../packages/contracts/src/desktop-read.js';
import type { Task } from '../packages/contracts/src/index.js';

it('owns one read model in the real actor, exposes committed configuration changes and resets after restart', async () => {
  const f = branchFixture();
  const task = f.engine.view(f.taskId).task;
  for (let index = 0; index < 4; index++) f.engine.userCreate(randomUUID(), f.input);
  f.store.releaseOwner(f.owner.id, f.owner.epoch);
  f.store.close();
  let client = await KernelClient.open(f.directory);
  try {
    const service = new DesktopService(client, f.directory, () => {});
    const read = (input: unknown) =>
      service.handle('desktop.read', input) as Promise<DesktopReadResult>;
    const first = await read({ limit: 2 });
    expect(first.total).toBe(5);
    expect(first.nextCursor?.anchor).toBeUndefined();
    expect(first.seekCursor?.anchor).toBeDefined();
    const compact = await read({
      cursor: first.seekCursor!,
      knownConfigurationHash: first.configurationHash,
      limit: 2,
    });
    expect(compact.navigation.projects).toBeNull();
    expect(compact.navigation.conversations).toHaveLength(2);
    const project = await service.handle('desktop.createNavigationProject', {
      id: 'actor-directory',
      name: 'Actor directory',
      roots: [],
      primaryRootId: null,
    });
    expect(project).toMatchObject({ id: 'actor-directory', revision: 1 });
    const changed = await read({
      cursor: first.seekCursor!,
      knownConfigurationHash: first.configurationHash,
      limit: 2,
    });
    expect(changed.configurationHash).not.toBe(first.configurationHash);
    expect(changed.navigation.projects).toMatchObject([{ id: 'actor-directory' }]);
    expect(changed.navigation.conversations).toEqual(compact.navigation.conversations);
    expect((await client.view(task.id)).task).toEqual(task);
    await client.close();
    client = await KernelClient.open(f.directory);
    const afterRestart = await client.request<DesktopReadPage>('desktop.read', {
      cursor: first.seekCursor!,
      knownConfigurationHash: changed.configurationHash,
      limit: 2,
    });
    expect(afterRestart.configurationHash).not.toBe(changed.configurationHash);
    expect(afterRestart.navigation.projects).toMatchObject([{ id: 'actor-directory' }]);
    expect((await client.view(task.id)).task as Task).toEqual(task);
  } finally {
    await client.close();
    f.close();
  }
});
