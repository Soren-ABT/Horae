import { z } from 'zod';
import { HoraeError, type Task } from '../../contracts/src/index.js';
import { PluginModelBackendSchema } from '../../contracts/src/model-backend.js';
import { Id } from '../../contracts/src/user-task-shared.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { pluginLock, readPluginPackage, taskPluginProject } from './extensions.js';

const Source = z.strictObject({
  backend: PluginModelBackendSchema,
  model: z.string().min(1).max(200).optional(),
  taskId: Id.optional(),
});

export function extensionProvider(
  store: Pick<Store, 'getRecord'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  raw: unknown,
) {
  const { backend, model, taskId } = Source.parse(raw);
  const lock = pluginLock(store, backend);
  if (
    !lock?.enabled ||
    lock.active?.packageHash !== backend.packageHash ||
    !lock.active.permissions.includes('providers')
  )
    throw new HoraeError(
      'PLUGIN_PROVIDER_CHANGED',
      'The configured provider package is no longer enabled',
    );
  if (taskId && backend.projectId) {
    const task = store.getRecord<Task>('task', taskId);
    if (!task || taskPluginProject(store, task) !== backend.projectId)
      throw new HoraeError(
        'PLUGIN_PROJECT_SCOPE',
        'The provider is unavailable in this project scope',
      );
  }
  const pkg = readPluginPackage(artifacts, backend.packageHash);
  const provider = pkg.providers.find(
    (entry) => entry.name === backend.providerName && entry.protocol === backend.protocol,
  );
  if (!provider || (model && !provider.models.includes(model)))
    throw new HoraeError(
      'PLUGIN_MODEL_UNAVAILABLE',
      'The model is absent from the locked plugin provider',
    );
  return { packageHash: backend.packageHash, module: provider.module, models: provider.models };
}
