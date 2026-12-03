import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  ExtensionCommandSchema,
  PLUGIN_PACKAGE_BYTES,
  PluginCatalogSchema,
  PluginPackageSchema,
  type ExtensionReply,
  type PluginCatalogRecord,
} from '../../contracts/src/extensions.js';
import type { KernelClient } from '../../kernel/src/index.js';
import { readNetworkBody } from '../../kernel/src/net-fetch.js';

const hash = (content: unknown) =>
  createHash('sha256').update(canonicalJson(content)).digest('hex');

async function download(url: string, fetcher: typeof fetch): Promise<unknown> {
  const signal = AbortSignal.timeout(15_000);
  const response = await fetcher(url, {
    signal,
    redirect: 'error',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new HoraeError('PLUGIN_DOWNLOAD_FAILED', 'The pinned plugin source returned an error');
  }
  const bytes = await readNetworkBody(response, PLUGIN_PACKAGE_BYTES, signal);
  if (bytes.length > PLUGIN_PACKAGE_BYTES)
    throw new HoraeError('PLUGIN_DOWNLOAD_LIMIT', 'The plugin source exceeds the transfer limit');
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
}

export async function manageExtensions(
  client: Pick<KernelClient, 'request'>,
  raw: unknown,
  fetcher: typeof fetch = fetch,
): Promise<ExtensionReply> {
  const input = ExtensionCommandSchema.parse(raw);
  if (input.action === 'import-catalog') {
    const catalog = PluginCatalogSchema.parse(await download(input.url, fetcher));
    if (hash(catalog) !== input.catalogHash)
      throw new HoraeError(
        'PLUGIN_CATALOG_MISMATCH',
        'The download disagrees with the pinned catalog digest',
      );
    return client.request('extensions.manage', {
      action: 'save-catalog',
      catalog,
      expectedRevision: input.expectedRevision,
      source: input.url,
    });
  }
  if (input.action !== 'install-from-catalog') return client.request('extensions.manage', input);
  const { from } = input;
  const catalogs = await client.request<PluginCatalogRecord[]>('extensions.manage', {
    action: 'catalogs',
  });
  const pinned = catalogs.find(
    (item) => item.catalog.id === from.catalogId && item.revision === from.catalogRevision,
  );
  const found = pinned?.catalog.entries.find(
    (entry) => entry.id === from.pluginId && entry.version === from.version,
  );
  if (!found) throw new HoraeError('PLUGIN_CATALOG_CONFLICT', 'The catalog entry is unavailable');
  const pkg = PluginPackageSchema.parse(await download(found.packageUrl, fetcher));
  return client.request('extensions.manage', {
    ...input,
    action: 'install',
    package: pkg,
    packageHash: found.packageHash,
  });
}
