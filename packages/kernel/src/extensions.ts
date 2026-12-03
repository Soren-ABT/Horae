import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ExtensionCommandSchema,
  PLUGIN_PACKAGE_BYTES,
  PluginCatalogRecordSchema,
  PluginInstallRecordSchema,
  PluginPackageSchema,
  PluginVersionRecordSchema,
  type ExtensionReply,
  type PluginInstallRecord,
  type PluginPermission,
  type PluginVersionRecord,
} from '../../contracts/src/extensions.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { ConversationRecord, NavigationProject } from '../../contracts/src/navigation.js';
import type { UserProjectGrant } from '../../contracts/src/user-task.js';

const PACKAGE = 'plugin-version';
const INSTALL = 'plugin-install';
const CATALOG = 'plugin-catalog';
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
type Command = ReturnType<typeof ExtensionCommandSchema.parse>;

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

export function activePluginLocks(
  store: Pick<Store, 'listRecords'>,
  projectId: string | null,
  permission: PluginPermission,
) {
  const scoped = new Map<string, PluginInstallRecord>();
  const rows = store
    .listRecords<unknown>(INSTALL)
    .map((row) => PluginInstallRecordSchema.parse(row));
  for (const row of rows) {
    if (!row.active || (row.projectId !== null && row.projectId !== projectId)) continue;
    if (!scoped.has(row.pluginId) || row.projectId === projectId) scoped.set(row.pluginId, row);
  }
  return [...scoped.values()]
    .filter((row) => row.enabled && row.active?.permissions.includes(permission))
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
}

export function readPluginPackage(artifacts: Pick<ArtifactStore, 'read'>, hash: string) {
  return PluginPackageSchema.parse(JSON.parse(artifacts.read(hash).toString('utf8')));
}

export function pluginLock(
  store: Pick<Store, 'getRecord'>,
  scope: { projectId: string | null; pluginId: string },
) {
  const raw = store.getRecord(INSTALL, digest([scope.projectId, scope.pluginId]));
  return raw === undefined ? null : PluginInstallRecordSchema.parse(raw);
}

export function taskPluginProject(store: Pick<Store, 'getRecord'>, task: Task): string | null {
  const member = store.getRecord<ConversationRecord>('navigation-conversation', task.id);
  const project = member?.projectId
    ? store.getRecord<NavigationProject>('navigation-project', member.projectId)
    : null;
  const grant = store.getRecord<UserProjectGrant>('user-project-grant', task.id);
  return project &&
    !project.deletedAt &&
    grant?.state === 'ACTIVE' &&
    grant.authorizationVersion === task.authorizationVersion &&
    project.roots.some((root) => root.snapshotId === grant.snapshotId)
    ? project.id
    : null;
}

/** Profile-owned registry. A version and a catalog entry both pin the same verified package. */
export class ExtensionAuthority {
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly owner: { id: string; epoch: number },
  ) {}

  manage(raw: unknown): ExtensionReply {
    const command = ExtensionCommandSchema.parse(raw);
    switch (command.action) {
      case 'list':
        return this.store
          .listRecords<unknown>(INSTALL)
          .map((record) => PluginInstallRecordSchema.parse(record));
      case 'catalogs':
        return this.store
          .listRecords<unknown>(CATALOG)
          .map((record) => PluginCatalogRecordSchema.parse(record));
      case 'inspect':
        return {
          lock: pluginLock(this.store, command),
          versions: this.store
            .listRecords<unknown>(PACKAGE)
            .map((record) => PluginVersionRecordSchema.parse(record))
            .filter((version) => version.pluginId === command.pluginId),
        };
      case 'save-catalog':
        return this.write(() => this.saveCatalog(command));
      case 'install':
        return this.write(() => this.install(command));
      case 'install-from-catalog':
      case 'import-catalog':
        return fail(
          'PLUGIN_DOWNLOAD_REQUIRED',
          'The controller must fetch the pinned package before installation',
        );
      default:
        return this.write(() => this.changeLock(command));
    }
  }

  private catalog(id: string) {
    const raw = this.store.getRecord(CATALOG, id);
    return raw === undefined ? null : PluginCatalogRecordSchema.parse(raw);
  }

  private saveCatalog(command: Extract<Command, { action: 'save-catalog' }>) {
    const previous = this.catalog(command.catalog.id);
    if ((previous?.revision ?? null) !== command.expectedRevision)
      fail('PLUGIN_CATALOG_CONFLICT', 'The plugin catalog revision changed');
    const row = PluginCatalogRecordSchema.parse({
      catalog: command.catalog,
      revision: (previous?.revision ?? 0) + 1,
      catalogHash: digest(command.catalog),
      source: command.source,
    });
    this.store.putRecord(CATALOG, command.catalog.id, row);
    this.store.appendEvent({
      taskId: null,
      type: 'PluginCatalogChanged',
      payload: {
        catalogId: command.catalog.id,
        revision: row.revision,
        catalogHash: row.catalogHash,
      },
    });
    return row;
  }

  private install(command: Extract<Command, { action: 'install' }>) {
    const pkg = command.package;
    const current = pluginLock(this.store, command);
    if ((current?.revision ?? null) !== command.expectedRevision)
      fail('PLUGIN_LOCK_CONFLICT', 'The plugin lock revision changed');
    this.checkProject(command.projectId);
    const saved = this.savePackage(command);
    const active = {
      version: saved.version,
      packageHash: saved.packageHash,
      permissions: [...command.permissions].sort(),
    };
    if (current?.enabled && canonicalJson(current.active) === canonicalJson(active)) return current;
    return this.saveLock({
      pluginId: pkg.id,
      projectId: command.projectId,
      enabled: true,
      revision: (current?.revision ?? 0) + 1,
      active,
      history: [
        ...(current?.active && current.active.packageHash !== active.packageHash
          ? [current.active]
          : []),
        ...(current?.history ?? []),
      ].slice(0, 24),
    });
  }

  private savePackage(command: Extract<Command, { action: 'install' }>): PluginVersionRecord {
    const pkg = command.package;
    const serialized = canonicalJson(pkg);
    if (
      Buffer.byteLength(serialized) > PLUGIN_PACKAGE_BYTES ||
      pkg.id !== command.pluginId ||
      digest(pkg) !== command.packageHash ||
      command.permissions.some((name) => !pkg.permissions.includes(name))
    )
      fail(
        'PLUGIN_PACKAGE_MISMATCH',
        'The package digest, identity or permission disagrees with installation',
      );
    const catalog = this.pinnedSource(command);
    const key = digest([pkg.id, pkg.version]);
    const stored = this.store.getRecord<PluginVersionRecord>(PACKAGE, key);
    if (stored && stored.packageHash !== command.packageHash)
      fail(
        'PLUGIN_VERSION_IMMUTABLE',
        'This plugin version is already bound to a different package',
      );
    if (stored) return stored;
    const packageHash = this.artifacts.put(serialized).hash;
    const record = PluginVersionRecordSchema.parse({
      pluginId: pkg.id,
      version: pkg.version,
      packageHash,
      name: pkg.name,
      description: pkg.description,
      permissions: pkg.permissions,
      catalog,
      installedAt: new Date().toISOString(),
    });
    this.store.putRecord(PACKAGE, key, record);
    return record;
  }

  private pinnedSource({
    from,
    package: pkg,
    packageHash,
  }: Extract<Command, { action: 'install' }>) {
    if (!from) return null;
    const known = this.catalog(from.catalogId);
    const entry = known?.catalog.entries.find(
      (row) => row.id === from.pluginId && row.version === from.version,
    );
    if (
      !entry ||
      !known ||
      known.revision !== from.catalogRevision ||
      entry.id !== pkg.id ||
      entry.version !== pkg.version ||
      entry.packageHash !== packageHash
    )
      fail('PLUGIN_CATALOG_CONFLICT', 'The package does not match the pinned catalog entry');
    return { id: from.catalogId, revision: known.revision, entry };
  }

  private changeLock(
    command: Extract<Command, { action: 'enable' | 'disable' | 'rollback' | 'remove' }>,
  ) {
    const old = pluginLock(this.store, command);
    if (!old?.active || old.revision !== command.expectedRevision)
      fail('PLUGIN_LOCK_CONFLICT', 'The plugin lock revision changed');
    const next = { ...old, revision: old.revision + 1 };
    if (command.action === 'remove')
      return this.saveLock({ ...next, enabled: false, active: null, history: [] });
    if (command.action === 'rollback') {
      const [active, ...history] = old.history;
      if (!active) fail('PLUGIN_NO_ROLLBACK', 'The installation has no previous lock');
      return this.saveLock({ ...next, active, history });
    }
    const enabled = command.action === 'enable';
    return enabled === old.enabled ? old : this.saveLock({ ...next, enabled });
  }

  private saveLock(record: PluginInstallRecord) {
    this.store.putRecord(INSTALL, digest([record.projectId, record.pluginId]), record);
    this.store.appendEvent({
      taskId: null,
      type: 'PluginLockChanged',
      payload: {
        pluginId: record.pluginId,
        projectId: record.projectId,
        revision: record.revision,
        enabled: record.enabled,
        packageHash: record.active?.packageHash ?? null,
      },
    });
    return record;
  }

  private checkProject(projectId: string | null): void {
    if (!projectId) return;
    const project = this.store.getRecord<{ deletedAt: string | null }>(
      'navigation-project',
      projectId,
    );
    if (!project || project.deletedAt)
      fail('PLUGIN_PROJECT_NOT_FOUND', 'The selected project is unavailable');
  }

  private write<T>(action: () => T): T {
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      return action();
    });
  }
}
