import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import { CreateNavigationProjectInputSchema } from '../../contracts/src/navigation.js';
import {
  ProjectManifestSchema,
  ProjectSnapshotSummarySchema,
} from '../../contracts/src/project.js';
import {
  PROJECT_FILE_QUERY_RESPONSE_BYTES,
  QueryProjectFileNamesInputSchema,
  type ProjectFileQueryScope,
  type ProjectFileNamesPage,
} from '../../contracts/src/project-file-query.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';

const NavigationProjectRecord = CreateNavigationProjectInputSchema.extend({
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  deletedAt: z.iso.datetime().nullable(),
});
const TaskSnapshotBinding = z.strictObject({
  taskId: z.string(),
  snapshotId: z.string(),
  manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
  authorizationVersion: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  state: z.enum(['ACTIVE', 'REVOKED']),
  policyVersion: z.literal('project-readonly-v1'),
});
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Desktop metadata authority only: no live source directory or file body is read. */
export class ProjectFileQueryAuthority {
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
  ) {}

  private validateScope(scope: ProjectFileQueryScope): void {
    if (scope.kind === 'navigation') {
      const raw = this.store.getRecord('navigation-project', scope.projectId);
      if (!raw) fail('PROJECT_NOT_FOUND', 'The navigation project is unavailable');
      const project = NavigationProjectRecord.parse(raw);
      if (project.deletedAt) fail('PROJECT_NOT_FOUND', 'The navigation project was removed');
      if (
        project.id !== scope.projectId ||
        project.revision !== scope.projectRevision ||
        project.primaryRootId !== scope.rootId
      )
        fail('PROJECT_QUERY_SCOPE_STALE', 'The navigation project or its primary source changed');
      const root = project.roots.find((entry) => entry.id === scope.rootId);
      if (!root || root.snapshotId !== scope.snapshotId)
        fail(
          'PROJECT_QUERY_SCOPE_STALE',
          'The selected source is not the current registered primary snapshot',
        );
    } else {
      const task = this.store.getRecord<Task>('task', scope.taskId);
      const root = this.store.getRecord<{ taskId: string }>('user-root', scope.taskId);
      const raw = this.store.getRecord('user-project-grant', scope.taskId);
      if (!task || task.id !== scope.taskId || !root || root.taskId !== scope.taskId || !raw)
        fail(
          'PROJECT_QUERY_TASK_SOURCE_REQUIRED',
          'The user task has no persistent project snapshot',
        );
      const binding = TaskSnapshotBinding.parse(raw);
      if (
        binding.taskId !== scope.taskId ||
        binding.snapshotId !== scope.snapshotId ||
        binding.manifestHash !== scope.manifestHash
      )
        fail('PROJECT_QUERY_SCOPE_STALE', 'The query differs from the task persistent snapshot');
      // Revocation limits model access, not the local user's ability to inspect registered metadata.
    }
  }

  query(raw: unknown): ProjectFileNamesPage {
    const input = QueryProjectFileNamesInputSchema.parse(raw);
    this.validateScope(input.scope);
    const stored = this.store.getRecord('project-snapshot', input.scope.snapshotId);
    if (!stored) fail('PROJECT_NOT_FOUND', 'The immutable snapshot is not registered');
    const summary = ProjectSnapshotSummarySchema.parse(stored);
    if (summary.id !== input.scope.snapshotId || summary.manifestHash !== input.scope.manifestHash)
      fail(
        'PROJECT_QUERY_SCOPE_STALE',
        'The snapshot identity or manifest differs from its registration',
      );
    const manifest = ProjectManifestSchema.parse(
      JSON.parse(this.artifacts.read(summary.manifestHash).toString('utf8')),
    );
    if (
      manifest.entries.length !== summary.fileCount ||
      manifest.totalBytes !== summary.totalBytes ||
      manifest.createdAt !== summary.createdAt ||
      manifest.excludedCount !== summary.excludedCount ||
      manifest.partial !== summary.partial ||
      manifest.policyVersion !== summary.policyVersion
    )
      fail('SNAPSHOT_ERROR', 'The registered summary differs from the immutable manifest');
    const normalized = input.query.toLowerCase();
    const catalogHash = createHash('sha256')
      .update(
        canonicalJson({
          policy: 'project-file-names-v1',
          scope: input.scope,
          manifestHash: summary.manifestHash,
          query: normalized,
        }),
      )
      .digest('hex');
    const matches = manifest.entries.filter((entry) =>
      entry.path.toLowerCase().includes(normalized),
    );
    if (
      input.cursor &&
      (input.cursor.catalogHash !== catalogHash || input.cursor.offset > matches.length)
    )
      fail('PROJECT_QUERY_CURSOR_STALE', 'The project scope or file-name search changed');
    const offset = input.cursor?.offset ?? 0;
    const page: ProjectFileNamesPage = {
      items: matches.slice(offset, offset + input.limit),
      scope: input.scope,
      total: matches.length,
      catalogHash,
      nextCursor: null,
      searchScope: 'registered-snapshot-file-paths-only',
    };
    for (;;) {
      page.nextCursor =
        offset + page.items.length < matches.length
          ? { catalogHash, offset: offset + page.items.length }
          : null;
      if (Buffer.byteLength(canonicalJson(page)) <= PROJECT_FILE_QUERY_RESPONSE_BYTES) return page;
      if (!page.items.length)
        fail('PROJECT_QUERY_RESPONSE_LIMIT', 'The file-name page exceeds the response bound');
      page.items.pop();
    }
  }
}
