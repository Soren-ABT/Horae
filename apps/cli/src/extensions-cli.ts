import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { canonicalJson } from '../../../packages/contracts/src/index.js';
import {
  ExtensionCommandSchema,
  PluginCatalogSchema,
  PluginPackageSchema,
  type PluginCatalogRecord,
} from '../../../packages/contracts/src/extensions.js';
import { sessionClient } from './session-client.js';

function expected(value: string | undefined): number | null {
  if (value === undefined) return null;
  if (!/^[1-9]\d*$/u.test(value)) throw new Error('Use a positive revision number.');
  return Number(value);
}

export async function runPluginsCli(args: string[]): Promise<unknown> {
  const {
    values,
    positionals: [action, target, ...rest],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      project: { type: 'string' },
      revision: { type: 'string' },
      permission: { type: 'string', multiple: true },
      digest: { type: 'string' },
      catalog: { type: 'string' },
      'catalog-revision': { type: 'string' },
    },
  });
  const api = sessionClient(values.server);
  const manage = (input: unknown) => api.manageExtensions(ExtensionCommandSchema.parse(input));
  const expectedRevision = expected(values.revision);
  const projectId = values.project ?? null;
  const permissions = values.permission ?? [];
  if ((action === 'list' || action === 'catalogs') && !target) return manage({ action });
  if (
    (action === 'inspect' ||
      action === 'enable' ||
      action === 'disable' ||
      action === 'rollback' ||
      action === 'remove') &&
    target &&
    !rest.length
  )
    return manage({
      action,
      pluginId: target,
      projectId,
      ...(action === 'inspect' ? {} : { expectedRevision }),
    });
  if (action === 'install' && target && !rest.length) {
    const pkg = PluginPackageSchema.parse(JSON.parse(await readFile(target, 'utf8')));
    const packageHash = createHash('sha256').update(canonicalJson(pkg)).digest('hex');
    if (values.digest && values.digest !== packageHash)
      throw new Error('The package does not match --digest.');
    return manage({
      action,
      pluginId: pkg.id,
      projectId,
      expectedRevision,
      permissions,
      package: pkg,
      packageHash,
    });
  }
  if (action === 'catalog-add' && target && !rest.length) {
    const catalog = PluginCatalogSchema.parse(JSON.parse(await readFile(target, 'utf8')));
    return manage({ action: 'save-catalog', catalog, expectedRevision });
  }
  if (action === 'catalog-import' && target && !rest.length && values.digest)
    return manage({
      action: 'import-catalog',
      url: target,
      catalogHash: values.digest,
      expectedRevision,
    });
  if (action === 'install-from-catalog' && target && rest.length === 1 && values.catalog) {
    const catalogId = values.catalog;
    const catalogRevision =
      expected(values['catalog-revision']) ??
      ((await api.manageExtensions({ action: 'catalogs' })) as PluginCatalogRecord[]).find(
        (row) => row.catalog.id === catalogId,
      )?.revision;
    return manage({
      action,
      pluginId: target,
      projectId,
      expectedRevision,
      permissions,
      from: { catalogId, catalogRevision, pluginId: target, version: rest[0] },
    });
  }
  throw new Error(
    'Use plugins list | inspect <id> | install <package.json> | enable|disable|rollback|remove <id> --revision <n> | catalogs | catalog-add <catalog.json> | catalog-import <https-url> --digest <hash> | install-from-catalog <id> <version> --catalog <id>.',
  );
}
