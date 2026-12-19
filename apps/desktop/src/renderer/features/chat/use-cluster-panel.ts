import { t } from '../../i18n.js';
import { useEffect, useRef, useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import type { UserClusterView } from '../../../../../../packages/contracts/src/cluster.js';
import { PanelReadOwner } from '../../panel-read-owner.js';

export function useClusterPanel(task: UserTaskView, retry = 0, enabled = true) {
  const taskId = task.view.task.id,
    revision = task.view.task.revision,
    provider = task.view.task.modelBinding.provider;
  const owner = useRef<PanelReadOwner<UserClusterView> | null>(null);
  const [snapshot, setSnapshot] = useState<{
    taskId: string;
    cluster: UserClusterView | null;
    error: string;
  }>({ taskId, cluster: null, error: '' });
  useEffect(() => {
    const reads = new PanelReadOwner<UserClusterView>();
    owner.current = reads;
    return () => reads.dispose();
  }, [taskId]);
  useEffect(() => {
    const reads = owner.current;
    if (!reads) return;
    if (!enabled) {
      reads.clear();
      return;
    }
    void reads.select(
      taskId + ':' + provider,
      () => window.horae.getUserCluster({ taskId, limit: 100 }),
      (cluster) => setSnapshot({ taskId, cluster, error: '' }),
      (failure) =>
        setSnapshot({
          taskId,
          cluster: null,
          error: failure instanceof Error ? failure.message : t('无法读取子智能体'),
        }),
    );
  }, [taskId, revision, provider, retry, enabled]);
  return snapshot.taskId === taskId ? snapshot : { taskId, cluster: null, error: '' };
}
