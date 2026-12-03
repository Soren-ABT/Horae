import type {
  ModelResourceCatalog,
  TaskResourceSnapshot,
} from '../../../../packages/contracts/src/model-resources.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { ConnectionSummary } from '../shared/types.js';

export function workspaceConnectionState({
  modelExecution,
  task,
  connections,
  taskResources,
  resources,
}: {
  modelExecution: boolean;
  task: UserTaskView;
  connections: ConnectionSummary[];
  taskResources: TaskResourceSnapshot | null | undefined;
  resources: ModelResourceCatalog | null | undefined;
}) {
  const { root } = task;
  const connection = connections.find((item) => item.id === root.modelBinding.connectionId);
  const frozenCandidate = taskResources?.pools
    .flatMap((pool) => pool.members)
    .find((member) => member.slot.modelBinding.connectionId === root.modelBinding.connectionId);
  const resourceApi = resources?.connections.find(
    (item) => item.id === frozenCandidate?.apiConnectionId,
  );
  const resourceModel = resources?.models.find((item) => item.id === frozenCandidate?.modelEntryId);
  const primaryConnectionIssue = taskResources
    ? !modelExecution
      ? '当前后端尚未开放模型执行。'
      : frozenCandidate &&
          (!resourceApi?.enabled || !resourceApi.hasCredential || !resourceModel?.enabled)
        ? '当前模型资源已停用或缺少凭据。'
        : null
    : !connection
      ? '冻结的连接已移除。'
      : connection.revision !== root.modelBinding.connectionRevision
        ? '连接版本已改变，请通过模型与模式交接更新任务。'
        : !connection.hasCredential
          ? '尚无凭证。保存后，可通过模型与模式交接更新连接版本。'
          : !modelExecution
            ? '当前后端尚未开放模型执行。'
            : null;
  const reviewerBinding = task.collaboration?.reviewer.modelBinding;
  const reviewerConnection = reviewerBinding
    ? connections.find((item) => item.id === reviewerBinding.connectionId)
    : null;
  const reviewerResource = taskResources?.pools
    .flatMap((pool) => pool.members)
    .find((member) => member.slot.modelBinding.connectionId === reviewerBinding?.connectionId);
  const reviewerResourceUnavailable =
    reviewerResource &&
    resources &&
    (!resources.models.find((m) => m.id === reviewerResource.modelEntryId)?.enabled ||
      !resources.connections.find(
        (api) => api.id === reviewerResource.apiConnectionId && api.enabled && api.hasCredential,
      ));
  const connectionIssue =
    primaryConnectionIssue ??
    (reviewerResourceUnavailable ? '审阅模型资源已停用或缺少凭据。' : null) ??
    (!taskResources &&
    reviewerBinding &&
    (!reviewerConnection ||
      reviewerConnection.revision !== reviewerBinding.connectionRevision ||
      !reviewerConnection.hasCredential)
      ? '审阅模型的连接或凭证已变化，请在额外审阅中重新配置。'
      : null);
  return { connectionIssue, primaryConnectionIssue };
}
