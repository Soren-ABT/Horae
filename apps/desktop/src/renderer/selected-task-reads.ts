import { useEffect, useMemo, useRef } from 'react';
import type { ModelTaskPlan } from '../../../../packages/contracts/src/model-task-plan.js';
import type { StoredEvent } from '../shared/types.js';
import type { AppController } from './app.js';
import { messagePageSize } from './message-page-controller.js';
import { ReadCoordinator } from './read-coordinator.js';
import { workspaceTaskReadKey } from './workspace-read-scope.js';
type Ports = Pick<
  AppController,
  | 'setUserTask'
  | 'setSelectedConversation'
  | 'setTaskResources'
  | 'setMessageNavigation'
  | 'setModelPlan'
  | 'setCluster'
  | 'setEvents'
  | 'setFrozenPreset'
  | 'setArtifact'
  | 'artifactGeneration'
  | 'selected'
  | 'view'
  | 'latestView'
  | 'shutdown'
  | 'selectedReader'
  | 'setError'
  | 'conversation'
  | 'resources'
  | 'connections'
>;
export function useSelectedTaskReads({
  setUserTask,
  setSelectedConversation,
  setTaskResources,
  setMessageNavigation,
  setModelPlan,
  setCluster,
  setEvents,
  setFrozenPreset,
  setArtifact,
  artifactGeneration,
  selected,
  view,
  latestView,
  shutdown,
  selectedReader,
  setError,
  conversation,
  resources,
  connections,
}: Ports): void {
  const readKey = view ? workspaceTaskReadKey(view.task) : null;
  const failedRead = useRef(false);
  const legacyModels = useMemo(
    () =>
      JSON.stringify(
        connections.map(({ id, revision, hasCredential }) => [id, revision, hasCredential]),
      ),
    [connections],
  );
  useEffect(() => {
    setUserTask(null);
    setSelectedConversation(null);
    setTaskResources(null);
    setMessageNavigation(null);
    setModelPlan(null);
    setCluster(null);
    setEvents([]);
    setFrozenPreset(null);
    setArtifact(null);
    artifactGeneration.current++;
  }, [selected]);
  useEffect(() => {
    failedRead.current = false;
    if (!selected || !view) return;
    let active = true;
    const current = () =>
      active && !!latestView.current && workspaceTaskReadKey(latestView.current.task) === readKey;
    const read = async () => {
      if (!current()) throw new Error('TASK_READ_SCOPE_CHANGED');
      const mock = latestView.current?.task.modelBinding.provider === 'mock';
      const [task, taskResourceSnapshot, agents] = await Promise.all([
        window.horae.getUserTask({ taskId: selected, latest: true, limit: messagePageSize }),
        window.horae.getTaskModelResources({ taskId: selected }),
        mock ? Promise.resolve(null) : window.horae.getUserCluster({ taskId: selected, limit: 50 }),
      ]);
      if (!current()) throw new Error('TASK_READ_SCOPE_CHANGED');
      const [plan, rows]: [ModelTaskPlan | null, StoredEvent[]] = task
        ? [null, []]
        : await Promise.all([
            mock ? Promise.resolve(null) : window.horae.getModelTaskPlan(selected),
            window.horae.getEvents(selected),
          ]);
      return { task, taskResourceSnapshot, agents, plan, rows };
    };
    const reader = new ReadCoordinator(
      () => {
        failedRead.current = false;
        return read().catch((error) => {
          if (current() && !shutdown.current) {
            failedRead.current = true;
            setError(error instanceof Error ? error.message : '任务读取失败');
          }
          throw error;
        });
      },
      ({ task, taskResourceSnapshot, agents, plan, rows }) => {
        if (shutdown.current || !current()) return;
        setUserTask(task);
        setTaskResources(taskResourceSnapshot);
        setCluster(agents);
        setModelPlan(plan);
        setEvents(rows);
      },
    );
    selectedReader.current = reader;
    return () => {
      active = false;
      reader.dispose();
      if (selectedReader.current === reader) selectedReader.current = null;
    };
  }, [selected, readKey]);
  useEffect(() => {
    // Run once for a new scope, then only on meaningful invalidation. Calling
    // refresh again during setup queues a redundant post-completion read.
    failedRead.current = false;
    void selectedReader.current?.refresh().catch(() => {});
  }, [selected, readKey, view?.task.revision, resources?.revision, legacyModels]);
  useEffect(() => {
    // A failed read after a write must not leave its controls waiting forever.
    // Retry the read on the next desktop update, even at the same revision.
    if (failedRead.current && !shutdown.current)
      void selectedReader.current?.refresh().catch(() => {});
  }, [view]);
  useEffect(() => {
    if (!conversation?.presetId || !conversation.presetRevision) {
      setFrozenPreset(null);
      return;
    }
    let active = true;
    void window.horae
      .getRunPreset({ presetId: conversation.presetId, revision: conversation.presetRevision })
      .then((value) => {
        if (active) setFrozenPreset(value);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : '运行预设读取失败');
      });
    return () => {
      active = false;
    };
  }, [conversation?.presetId, conversation?.presetRevision]);
}
