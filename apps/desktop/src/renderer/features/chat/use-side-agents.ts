import { t } from '../../i18n.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { useSubagentList } from '../../subagent-history.js';
import { sideAgentEntries } from './side-agent-list.js';
import { useClusterPanel } from './use-cluster-panel.js';

export function useSideAgents(task: UserTaskView, enabled: boolean, retry: number) {
  const { cluster, error: clusterError } = useClusterPanel(task, retry, enabled);
  const { records, error: delegateError } = useSubagentList(task.view.task.id, enabled, retry);
  return {
    cluster,
    entries: sideAgentEntries(records ?? [], cluster),
    complete: !!cluster && !!records,
    errors: [
      delegateError && t('委派记录：') + delegateError,
      clusterError && t('集群工作包：') + clusterError,
    ].filter(Boolean),
  };
}
