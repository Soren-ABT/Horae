import { useEffect, useRef } from 'react';
import type { UserResearchView } from '../../../../packages/contracts/src/research.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { PanelReadOwner } from './panel-read-owner.js';
import { workspaceCandidateReadKey } from './workspace-read-scope.js';
type Ports = Pick<
  UserWorkspaceController,
  | 'setResearchLoading'
  | 'task'
  | 'setResearchView'
  | 'setResearchError'
  | 'researchIdentity'
  | 'setResearchAck'
  | 'researchRevision'
>;
export function useWorkspaceResearchRead(ports: Ports): void {
  const latest = useRef(ports);
  latest.current = ports;
  const reads = useRef<PanelReadOwner<UserResearchView> | null>(null);
  const enabled = ports.task.view.task.mode === 'research' || !!ports.task.priorResearchPolicy;
  const scope = enabled ? workspaceCandidateReadKey(ports.task) : null;
  useEffect(() => {
    ports.setResearchLoading(scope !== null);
    ports.setResearchView(null);
    ports.setResearchAck(null);
    ports.setResearchError('');
    if (scope === null) return;
    const owner = new PanelReadOwner<UserResearchView>();
    reads.current = owner;
    return () => {
      owner.dispose();
      if (reads.current === owner) reads.current = null;
    };
  }, [scope]);
  useEffect(() => {
    const owner = reads.current;
    if (!owner || scope === null) return;
    const current = () =>
      reads.current === owner &&
      (latest.current.task.view.task.mode === 'research' ||
        latest.current.task.priorResearchPolicy) &&
      workspaceCandidateReadKey(latest.current.task) === scope;
    void owner.select(
      scope,
      async () => {
        if (!current()) throw new Error('WORKSPACE_READ_SCOPE_CHANGED');
        return window.horae.getUserResearch({ taskId: latest.current.task.view.task.id });
      },
      (value) => {
        if (!current()) return;
        const next = latest.current;
        next.setResearchView(value);
        next.setResearchError('');
        const identity = next.researchIdentity(value);
        next.setResearchAck((old) => (old && old.identity === identity ? old : null));
        next.setResearchLoading(false);
      },
      (error) => {
        if (!current()) return;
        const next = latest.current;
        next.setResearchView(null);
        next.setResearchAck(null);
        next.setResearchError(
          error instanceof Error ? error.message : '科研交付状态暂时无法读取。',
        );
        next.setResearchLoading(false);
      },
    );
  }, [scope, ports.researchRevision]);
}

export function createWorkspaceResearchIdentity(
  task: UserTaskView,
): (value: UserResearchView) => string {
  return (value: UserResearchView) =>
    JSON.stringify([
      task.view.task.id,
      task.view.task.inputVersion,
      task.view.task.contractVersion,
      task.view.task.authorizationVersion,
      task.view.task.ownerEpoch,
      value.policy?.revision,
      value.policy?.artifactHash,
      value.dossier?.id,
      value.dossier?.revision,
      value.dossier?.artifactHash,
      value.check?.id,
      value.check?.artifactHash,
      value.deliveryCandidate?.turnId,
      value.deliveryCandidate?.artifactHash,
    ]);
}
