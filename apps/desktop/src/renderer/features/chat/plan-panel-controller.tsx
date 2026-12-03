import { useClusterPanel } from './use-cluster-panel.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
export type PlanPanelProps = {
  task: UserTaskView;
  steps: string;
  onAgents: () => void;
  onSubagents: () => void;
};
export function usePlanPanelController({ task, steps, onAgents, onSubagents }: PlanPanelProps) {
  const { cluster, error } = useClusterPanel(task);
  const plan = cluster?.plan;
  return { task, steps, onAgents, onSubagents, cluster, plan, error };
}
