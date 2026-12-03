import { createHash } from 'node:crypto';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import type { UserWorkspace } from '../../contracts/src/user-task.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import { loadProjectManifest } from '../../projects/src/index.js';
import { loadWorkspaceRevision } from '../../workspaces/src/index.js';
import { diff } from '../../workspaces/src/manifest.js';
import {
  restoredWorkspaceRoots,
  confirmRestoredWorkspaceRoot,
} from '../../storage/src/workspace-root-authorization.js';
import { approvedWorkspaceRoot } from './workspace-root-binding.js';
import {
  WorkspacePublicationManager,
  type PublicationInputFile,
  type PublicationJournal,
  type PublicationDecision,
} from '../../workspaces/src/publication.js';

const KEY = 'workspace-publication-commits';

/** The DB owns acceptance; the filesystem manager owns only the corresponding durable effect. */
export class WorkspacePublicationAuthority {
  private readonly manager: WorkspacePublicationManager;
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly owner: { id: string; epoch: number },
  ) {
    this.manager = new WorkspacePublicationManager(store.dataDir);
  }

  private commits(): Record<string, true> {
    const row = this.store.db.prepare('SELECT json FROM metadata WHERE key=?').get(KEY) as
      { json: string } | undefined;
    const value = row ? JSON.parse(row.json) : {};
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.entries(value).some(
        ([id, committed]) => !/^[a-f0-9]{64}$/.test(id) || committed !== true,
      )
    )
      throw new Error('UNREADABLE_PUBLICATION_COMMIT_FACTS');
    return value;
  }

  private mark(id: string, committed: boolean): void {
    const values = this.commits();
    if (committed) values[id] = true;
    else delete values[id];
    this.store.db
      .prepare(
        'INSERT INTO metadata(key,json) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json',
      )
      .run(KEY, canonicalJson(values));
  }

  private files(fromHash: string, toHash: string): PublicationInputFile[] {
    const from = loadWorkspaceRevision(this.store.dataDir, fromHash),
      to = loadWorkspaceRevision(this.store.dataDir, toHash);
    if (
      from.workspaceId !== to.workspaceId ||
      to.parentRevisionHash !== fromHash ||
      from.sourceRoot !== to.sourceRoot ||
      canonicalJson(from.roots ?? []) !== canonicalJson(to.roots ?? [])
    )
      throw new Error('WORKSPACE_PUBLICATION_REVISION_MISMATCH');
    if (!to.sourceRoot) return [];
    const before = loadProjectManifest(this.store.dataDir, from.project),
      after = loadProjectManifest(this.store.dataDir, to.project);
    return diff(before, after).map((change) => {
      const slash = change.path.indexOf('/'),
        alias = change.path.slice(0, slash);
      const additional = slash < 0 ? undefined : to.roots?.find((root) => root.alias === alias);
      return {
        root: approvedWorkspaceRoot(additional?.path ?? to.sourceRoot!),
        path: additional ? change.path.slice(slash + 1) : change.path,
        beforeHash: change.beforeHash,
        afterHash: change.afterHash,
        beforeBytes: change.beforeHash ? this.artifacts.read(change.beforeHash) : null,
        afterBytes: change.afterHash ? this.artifacts.read(change.afterHash) : null,
      };
    });
  }

  publish(taskId: string, commandId: string, fromRevision: string, toRevision: string): void {
    this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
    this.store.assertEffectTransaction();
    const files = this.files(fromRevision, toRevision);
    if (!files.length) return;
    const workspace = this.store.getRecord<UserWorkspace>('user-workspace', taskId);
    if (workspace && this.isRootRevalidationRequired(workspace.id))
      throw new Error('RESTORED_WORKSPACE_REAUTHORIZATION_REQUIRED');
    const task = this.store.getRecord<Task>('task', taskId);
    if (!task || !this.authorized(taskId, fromRevision, task.authorizationVersion))
      throw new Error('WORKSPACE_PUBLICATION_AUTHORITY_CHANGED');
    const id = this.manager.stage({
      taskId,
      commandId,
      ownerEpoch: this.owner.epoch,
      authorityVersion: task.authorizationVersion,
      fromRevision,
      toRevision,
      files,
    });
    this.store.afterTransaction(
      () => {
        const journal = this.manager.pending().find((value) => value.id === id)!;
        const decision = this.decision(journal);
        if (decision === 'BLOCKED') throw new Error('WORKSPACE_PUBLICATION_RECOVERY_REQUIRED');
        this.manager.finish(id, decision === 'ACCEPTED');
        this.store.transaction(() => this.mark(id, false));
      },
      () => this.manager.finish(id, false),
    );
    this.manager.apply(id);
    this.mark(id, true);
  }

  private decision(journal: PublicationJournal): PublicationDecision {
    this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
    // Terminal cleanup only removes this intent; it never follows the old project paths.
    if (journal.completion === true) return this.commits()[journal.id] ? 'ACCEPTED' : 'BLOCKED';
    if (journal.completion === false) return 'REJECTED';
    if (!this.authorized(journal.taskId, journal.fromRevision, journal.authorityVersion))
      return 'BLOCKED';
    const workspace = this.store.getRecord<UserWorkspace>('user-workspace', journal.taskId)!;
    const expected = this.files(journal.fromRevision, journal.toRevision);
    const binding = (
      files: readonly {
        root: string;
        path: string;
        beforeHash: string | null;
        afterHash: string | null;
      }[],
    ) =>
      canonicalJson(
        files.map(({ root, path, beforeHash, afterHash }) => ({
          root,
          path,
          beforeHash,
          afterHash,
        })),
      );
    if (binding(expected) !== binding(journal.files)) return 'BLOCKED';
    if (workspace.revisionHash === journal.toRevision && this.commits()[journal.id])
      return 'ACCEPTED';
    if (workspace.revisionHash === journal.fromRevision) return 'REJECTED';
    return 'BLOCKED';
  }

  private authorized(taskId: string, fromHash: string, version: number): boolean {
    const task = this.store.getRecord<Task>('task', taskId),
      workspace = this.store.getRecord<UserWorkspace>('user-workspace', taskId),
      from = loadWorkspaceRevision(this.store.dataDir, fromHash);
    if (
      !task ||
      !workspace ||
      this.isRootRevalidationRequired(workspace.id) ||
      workspace.taskId !== taskId ||
      workspace.state !== 'ACTIVE' ||
      workspace.id !== from.workspaceId ||
      task.authorizationVersion !== version ||
      workspace.authorizationVersion !== version ||
      !workspace.rootPath ||
      !from.sourceRoot
    )
      return false;
    const roots = (items: readonly { alias: string; path: string }[]) =>
      canonicalJson(items.map(({ alias, path }) => ({ alias, path: approvedWorkspaceRoot(path) })));
    return (
      approvedWorkspaceRoot(workspace.rootPath) === approvedWorkspaceRoot(from.sourceRoot) &&
      roots(workspace.roots ?? []) === roots(from.roots ?? [])
    );
  }

  recover(): void {
    // A nested authority sees uncommitted heads. Only an outer entry may decide recovery.
    if (this.store.db.inTransaction) return;
    const result = this.manager.recover((journal) => this.decision(journal));
    const blocked = result.filter((row) => row.status === 'BLOCKED');
    if (blocked.length)
      throw new Error('WORKSPACE_PUBLICATION_RECOVERY_REQUIRED:' + canonicalJson(blocked));
    for (const row of result) this.store.transaction(() => this.mark(row.id, false));
  }

  isRootRevalidationRequired(workspaceId: string): boolean {
    return restoredWorkspaceRoots(this.store)[workspaceId] === true;
  }

  reauthorize(workspaceId: string): void {
    this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
    this.store.assertEffectTransaction();
    confirmRestoredWorkspaceRoot(this.store, workspaceId);
  }
}

/** Stable transition identity supplements the caller's original user/operation identity. */
export function workspacePublicationCommand(taskId: string, from: string, to: string): string {
  return createHash('sha256').update(canonicalJson({ taskId, from, to })).digest('hex');
}
