import { useEffect, useRef } from 'react';
import type { UserWorkspaceController } from './user-workspace.js';
import type { PermissionStateView } from '../../../../packages/contracts/src/sandbox.js';
import { PanelReadOwner } from './panel-read-owner.js';
import { workspaceTaskReadKey } from './workspace-read-scope.js';
type Ports = Pick<UserWorkspaceController, 'view' | 'setPermission'>;
export function useWorkspacePermissionRead(ports: Ports): void {
  const latest = useRef(ports);
  latest.current = ports;
  const reads = useRef<PanelReadOwner<PermissionStateView> | null>(null);
  const scope = workspaceTaskReadKey(ports.view.task);
  useEffect(() => {
    const owner = new PanelReadOwner<PermissionStateView>();
    reads.current = owner;
    return () => {
      owner.dispose();
      if (reads.current === owner) reads.current = null;
    };
  }, [scope]);
  const refresh = (): Promise<void> => {
    const owner = reads.current;
    if (!owner) return Promise.resolve();
    const key = workspaceTaskReadKey(latest.current.view.task);
    const current = () =>
      reads.current === owner && workspaceTaskReadKey(latest.current.view.task) === key;
    return owner.select(
      key,
      async () => {
        if (!current()) throw new Error('WORKSPACE_READ_SCOPE_CHANGED');
        return window.horae.getPermissionState({ taskId: latest.current.view.task.id });
      },
      (next) => {
        if (current()) latest.current.setPermission({ view: next, refresh });
      },
      () => {
        // A missing permission view only hides the menu; the kernel still enforces.
        if (current()) latest.current.setPermission({ view: null, refresh });
      },
    );
  };
  useEffect(() => {
    void refresh();
  }, [scope, ports.view.task.revision]);
}
