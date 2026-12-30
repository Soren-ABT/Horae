import type { ApiConnectionRecord } from '../../contracts/src/model-resources.js';
import type { ModelBackend } from '../../contracts/src/model-backend.js';
import type { extensionProvider } from '../../kernel/src/extension-providers.js';
import type { KernelClient } from '../../kernel/src/index.js';
import { readNetworkBody } from '../../kernel/src/net-fetch.js';

async function json(url: URL, fetcher: typeof fetch, signal: AbortSignal, init?: RequestInit) {
  const response = await fetcher(url, { ...init, signal, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error('MODEL_CATALOG_UNAVAILABLE'), { status: response.status });
  }
  const limit = 512 * 1024;
  const bytes = await readNetworkBody(response, limit, signal);
  if (bytes.length > limit) throw new Error('MODEL_CATALOG_LIMIT');
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
}

async function vertexModels(
  backend: Extract<ModelBackend, { kind: 'vertex' }>,
  endpoint: string,
  key: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
) {
  const token =
    backend.auth === 'adc'
      ? await new (await import('google-auth-library')).GoogleAuth({
          projectId: backend.project,
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        }).getAccessToken()
      : key;
  if (!token) throw new Error('VERTEX_CREDENTIAL_UNAVAILABLE');
  const url = new URL('/v1beta1/publishers/google/models', endpoint);
  url.searchParams.set('pageSize', '100');
  const all = new Set<string>();
  for (let page = 0; page < 8; page++) {
    const raw = await json(url, fetcher, signal, {
      headers: { Authorization: 'Bearer ' + token, 'x-goog-user-project': backend.project },
    });
    for (const entry of Array.isArray(raw.publisherModels) ? raw.publisherModels : []) {
      const name = typeof entry?.name === 'string' ? entry.name.split('/').at(-1) : undefined;
      if (name?.startsWith('gemini-') && name.length <= 200) all.add(name);
    }
    if (typeof raw.nextPageToken !== 'string' || !raw.nextPageToken) break;
    url.searchParams.set('pageToken', raw.nextPageToken);
  }
  return [...all];
}

export async function backendModels(
  record: ApiConnectionRecord & { backend: Exclude<ModelBackend, { kind: 'openai-chat' }> },
  key: string,
  client: Pick<KernelClient, 'request'>,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<string[]> {
  const { backend, endpoint } = record;
  switch (backend.kind) {
    case 'bedrock':
      return (await import('../../providers/src/bedrock.js')).bedrockModels(
        backend,
        endpoint,
        key,
        fetcher,
        signal,
      );
    case 'vertex':
      return vertexModels(backend, endpoint, key, fetcher, signal);
    case 'copilot':
      return (await import('../../providers/src/copilot.js')).copilotModels(backend, key, signal);
    case 'ollama': {
      const raw = await json(new URL(endpoint + '/api/tags'), fetcher, signal);
      return (Array.isArray(raw.models) ? raw.models : []).flatMap((entry: { name?: unknown }) =>
        typeof entry?.name === 'string' && entry.name.length <= 200 ? [entry.name] : [],
      );
    }
    case 'plugin': {
      const source = await client.request<ReturnType<typeof extensionProvider>>(
        'extensions.provider',
        { backend },
      );
      return source.models;
    }
  }
}
