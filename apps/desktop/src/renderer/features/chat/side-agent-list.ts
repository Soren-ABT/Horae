import { t } from '../../i18n.js';
import type {
  ClusterScope,
  UserClusterView,
} from '../../../../../../packages/contracts/src/cluster.js';
import type { UserSubagentView } from '../../../../../../packages/contracts/src/subagent.js';
import { delegateStatus } from '../../subagent-history.js';
import { statusCopy } from './side-panel-types.js';

export type AgentGroup = 'opened' | 'completed' | 'stopped';
export const agentGroupLabels: Record<AgentGroup, string> = {
  opened: '已开启',
  completed: '完成',
  stopped: '已终止',
};

type AgentEntry = {
  key: string;
  title: string;
  seed: string;
  status: string;
  group: AgentGroup;
  date: string | null;
} & ({ kind: 'delegate'; record: UserSubagentView } | { kind: 'scope'; scope: ClusterScope });

export function agentGroup(state: UserSubagentView['state'] | ClusterScope['state']): AgentGroup {
  switch (state) {
    case 'SUCCEEDED':
    case 'CLOSED':
      return 'completed';
    case 'FAILED':
    case 'ORPHANED':
    case 'CANCELLED':
      return 'stopped';
    default:
      return 'opened';
  }
}

export function sideAgentEntries(
  records: UserSubagentView[],
  cluster: UserClusterView | null,
): AgentEntry[] {
  const delegates = records
    .toSorted((a, b) => (b.settledAt ?? b.createdAt).localeCompare(a.settledAt ?? a.createdAt))
    .map((record): AgentEntry => ({
      kind: 'delegate',
      record,
      key: 'delegate:' + record.id,
      seed: record.id,
      title: record.goal || t('子代理委派 · {id}', { id: record.id.slice(-6) }),
      status: delegateStatus[record.state],
      group: agentGroup(record.state),
      date: record.settledAt ?? record.createdAt,
    }));
  return [
    ...delegates,
    ...(cluster?.scopes ?? []).map((scope): AgentEntry => ({
      kind: 'scope',
      scope,
      key: 'scope:' + scope.id,
      seed: scope.roleId + scope.id,
      title:
        cluster?.plan?.roles.find((role) => role.id === scope.roleId)?.label || scope.packet.goal,
      status: statusCopy[scope.state],
      group: agentGroup(scope.state),
      date: null,
    })),
  ];
}
