import { useEffect, useMemo } from 'react';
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
    if (!selected || !view) return;
    let active = true;
    const current = () =>
      active && !!latestView.current && workspaceTaskReadKey(latestView.current.task) === readKey;
    const reader = new ReadCoordinator(
      async () => {
        if (!current()) throw new Error('TASK_READ_SCOPE_CHANGED');
        const mock = latestView.current?.task.modelBinding.provider === 'mock';
        const [task, taskResourceSnapshot, agents] = await Promise.all([
          window.horae.getUserTask({ taskId: selected, latest: true, limit: messagePageSize }),
          window.horae.getTaskModelResources({ taskId: selected }),
          mock
            ? Promise.resolve(null)
            : window.horae.getUserCluster({ taskId: selected, limit: 50 }),
        ]);
        if (!current()) throw new Error('TASK_READ_SCOPE_CHANGED');
        const [plan, rows]: [ModelTaskPlan | null, StoredEvent[]] = task
          ? [null, []]
          : await Promise.all([
              mock ? Promise.resolve(null) : window.horae.getModelTaskPlan(selected),
              window.horae.getEvents(selected),
            ]);
        return { task, taskResourceSnapshot, agents, plan, rows };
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
    void reader.refresh().catch((e) => {
      if (active && !shutdown.current) setError(e instanceof Error ? e.message : '任务读取失败');
    });
    return () => {
      active = false;
      reader.dispose();
      if (selectedReader.current === reader) selectedReader.current = null;
    };
  }, [selected, readKey]);
  useEffect(() => {
    void selectedReader.current?.refresh().catch((error) => {
      if (!shutdown.current) setError(error instanceof Error ? error.message : '任务读取失败');
    });
  }, [selected, view?.task.revision, resources?.revision, legacyModels]);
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
