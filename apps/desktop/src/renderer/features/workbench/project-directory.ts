import { t } from '../../i18n.js';
import type { UserWorkspace } from '../../../../../../packages/contracts/src/user-task.js';

type DirectoryPage = {
  files: { path: string; status?: 'added' | 'modified' }[];
  started: boolean;
  pending: boolean;
  hasMore: boolean;
  error: string;
};

/** Merge two sorted, paged lists. Only expose paths known on both sides of the cursor. */
export class ProjectDirectory {
  private readonly base = new Set<string>();
  private readonly edits = new Map<string, 'added' | 'modified' | 'deleted'>();
  private baseCursor: string | null | undefined;
  private changesCursor: string | null | undefined;
  private readonly listeners = new Set<() => void>();
  private page: DirectoryPage = {
    files: [],
    started: false,
    pending: false,
    hasMore: true,
    error: '',
  };

  constructor(readonly workspace: UserWorkspace) {}

  snapshot = () => this.page;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(next: DirectoryPage) {
    this.page = next;
    this.listeners.forEach((listener) => listener());
  }
  loadMore = async () => {
    if (this.page.pending || !this.page.hasMore) return;
    this.publish({ ...this.page, started: true, pending: true, error: '' });
    try {
      const { baseSnapshotId, baseManifestHash, taskId, revisionHash } = this.workspace;
      const [base, edits] = await Promise.all([
        this.baseCursor === null
          ? null
          : window.horae.getProjectSnapshot({
              snapshotId: baseSnapshotId,
              limit: 50,
              ...(this.baseCursor ? { afterPath: this.baseCursor } : {}),
            }),
        this.changesCursor === null
          ? null
          : window.horae.getUserWorkspace({
              taskId,
              limit: 50,
              ...(this.changesCursor ? { afterPath: this.changesCursor } : {}),
            }),
      ]);
      if (
        base &&
        (base.summary.id !== baseSnapshotId || base.summary.manifestHash !== baseManifestHash)
      )
        throw new Error(t('项目快照已变更，请重新打开目录。'));
      if (
        edits &&
        (edits.workspace?.revisionHash !== revisionHash || edits.workspace.state !== 'ACTIVE')
      )
        throw new Error(t('项目版本已更新，请从当前版本打开目录。'));
      if (base) {
        for (const entry of base.entries) this.base.add(entry.path);
        this.baseCursor = base.nextAfterPath;
      }
      if (edits) {
        for (const entry of edits.changes)
          this.edits.set(
            entry.path,
            entry.afterHash === null ? 'deleted' : entry.beforeHash === null ? 'added' : 'modified',
          );
        this.changesCursor = edits.nextAfterPath;
      }
      const frontier = [this.baseCursor, this.changesCursor]
        .filter((path): path is string => !!path)
        .sort()[0];
      const paths = new Set(this.base);
      for (const [path, status] of this.edits) {
        if (status !== 'deleted') paths.add(path);
        else paths.delete(path);
      }
      const files = [...paths]
        .filter((path) => !frontier || path <= frontier)
        .sort()
        .map((path) => {
          const status = this.edits.get(path);
          return status && status !== 'deleted' ? { path, status } : { path };
        });
      this.publish({ files, started: true, pending: false, hasMore: !!frontier, error: '' });
    } catch (failure) {
      this.publish({
        ...this.page,
        pending: false,
        error: failure instanceof Error ? failure.message : t('无法读取项目目录'),
      });
    }
  };
}
