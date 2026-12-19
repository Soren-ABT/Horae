import type {
  ModelResourceCatalog,
  TaskResourceSnapshot,
} from '../../../../packages/contracts/src/model-resources.js';
import type { RealModelBinding } from '../../../../packages/contracts/src/model-execution.js';
import type {
  ChatModelAvailability,
  UserTaskView,
} from '../../../../packages/contracts/src/user-task.js';
import type { ConnectionSummary } from '../shared/types.js';

type ConnectionNotice = { text: string; action?: 'model' | 'api' };

function problem(state: ChatModelAvailability | undefined): ConnectionNotice | null {
  const subject = '所选模型';
  switch (state) {
    case 'CONNECTION_CHANGED':
      return { text: subject + '的连接已变更。', action: 'model' };
    case 'CONNECTION_REMOVED':
      return { text: subject + '的 API 连接已移除。', action: 'model' };
    case 'MODEL_REMOVED':
      return { text: subject + '已移除。', action: 'model' };
    case 'API_DISABLED':
      return { text: subject + '的 API 已停用。', action: 'api' };
    case 'MODEL_DISABLED':
      return { text: subject + '已停用。', action: 'api' };
    case 'CREDENTIAL_MISSING':
      return { text: subject + '尚未配置凭据。', action: 'api' };
    default:
      return null;
  }
}

export function workspaceConnectionState({
  modelExecution,
  task,
  connections,
  taskResources,
  resources,
}: {
  modelExecution: boolean | undefined;
  task: UserTaskView;
  connections: ConnectionSummary[];
  taskResources: TaskResourceSnapshot | null | undefined;
  resources: ModelResourceCatalog | null | undefined;
}) {
  // Older daemons omit availability. Only a known catalog entry is evidence of a problem.
  function fromCatalog(binding: RealModelBinding): ChatModelAvailability | undefined {
    const candidate = taskResources?.pools
      .flatMap((pool) => pool.members)
      .find(
        (member) =>
          member.slot.modelBinding.connectionId === binding.connectionId &&
          member.slot.modelBinding.connectionRevision === binding.connectionRevision,
      );
    if (candidate && resources) {
      const api = resources.connections.find((item) => item.id === candidate.apiConnectionId);
      const model = resources.models.find((item) => item.id === candidate.modelEntryId);
      if (!api) return 'CONNECTION_REMOVED';
      if (!model) return 'MODEL_REMOVED';
      if (!api.enabled) return 'API_DISABLED';
      if (!model.enabled) return 'MODEL_DISABLED';
      return api.hasCredential ? 'AVAILABLE' : 'CREDENTIAL_MISSING';
    }
    const connection = connections.find((item) => item.id === binding.connectionId);
    if (!connection) return undefined;
    if (connection.revision !== binding.connectionRevision) return 'CONNECTION_CHANGED';
    return connection.hasCredential ? 'AVAILABLE' : 'CREDENTIAL_MISSING';
  }
  const primary =
    modelExecution === false
      ? { text: '当前服务未启用模型执行。' }
      : problem(task.modelAvailability?.primary ?? fromCatalog(task.root.modelBinding));
  const connectionNotice = primary;
  return {
    connectionNotice,
    connectionIssue: connectionNotice?.text ?? null,
    primaryConnectionIssue: primary?.text ?? null,
  };
}
