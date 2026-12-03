import { useEffect, useRef } from 'react';
import type { UserWorkspaceController } from './user-workspace.js';
import type { StoredEvent } from '../shared/types.js';
import { PanelReadOwner } from './panel-read-owner.js';
import { workspaceTaskReadKey } from './workspace-read-scope.js';
type Ports = Pick<UserWorkspaceController, 'panel' | 'view' | 'setRunEvents' | 'setRunEventsError'>;
export function useWorkspaceHistoryRead(ports: Ports): void {
  const latest = useRef(ports);
  latest.current = ports;
  const reads = useRef<PanelReadOwner<StoredEvent[]> | null>(null);
  const scope = workspaceTaskReadKey(ports.view.task);
  useEffect(() => {
    const owner = new PanelReadOwner<StoredEvent[]>();
    reads.current = owner;
    return () => {
      owner.dispose();
      if (reads.current === owner) reads.current = null;
    };
  }, [scope]);
  useEffect(() => {
    const owner = reads.current;
    if (!owner) return;
    if (ports.panel !== 'run') {
      owner.clear();
      return;
    }
    const current = () =>
      reads.current === owner &&
      latest.current.panel === 'run' &&
      workspaceTaskReadKey(latest.current.view.task) === scope;
    void owner.select(
      scope,
      async () => {
        if (!current()) throw new Error('WORKSPACE_READ_SCOPE_CHANGED');
        return window.horae.getEvents(latest.current.view.task.id);
      },
      (rows) => {
        if (!current()) return;
        latest.current.setRunEvents(rows);
        latest.current.setRunEventsError('');
      },
      (error) => {
        if (current())
          latest.current.setRunEventsError(
            error instanceof Error ? error.message : '运行记录读取失败',
          );
      },
    );
  }, [scope, ports.panel, ports.view.task.revision]);
}
