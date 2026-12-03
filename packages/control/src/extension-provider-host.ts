import { HoraeError } from '../../contracts/src/index.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { extensionProvider } from '../../kernel/src/extension-providers.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { ConnectionConfig, NativeTransport } from '../../providers/src/types.js';
import { executeExtension } from './extension-sandbox.js';

export function extensionProviderTransport(
  client: Pick<KernelClient, 'request'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  config: Readonly<ConnectionConfig>,
  taskId?: string,
): NativeTransport | undefined {
  const backend = config.backend;
  if (backend?.kind !== 'plugin') return undefined;
  return async (body, signal) => {
    const source = await client.request<ReturnType<typeof extensionProvider>>(
      'extensions.provider',
      {
        backend,
        model: config.model,
        ...(taskId ? { taskId } : {}),
      },
    );
    const result = await executeExtension(
      artifacts,
      source,
      { kind: 'provider', model: config.model, request: body },
      { timeoutMs: 20_000, ...(signal ? { signal } : {}) },
    );
    if (!Array.isArray(result) || result.length > 512)
      throw new HoraeError(
        'PLUGIN_PROVIDER_RESULT',
        'The isolated provider must return bounded protocol frames',
      );
    return (async function* () {
      for (const frame of result) {
        signal?.throwIfAborted();
        yield frame;
      }
    })();
  };
}
