import { t } from '../i18n.js';
import type {
  ApiConnectionSummary,
  ModelEntrySummary,
  ModelResourceCatalog,
  ResourceRole,
  RolePool,
  SaveApiConnectionInput,
  SaveModelEntryInput,
} from '../../../../../packages/contracts/src/model-resources.js';
import type { RefObject } from 'react';

interface ResourceActionPorts {
  memoryRequest: RefObject<number>;
  pool: RolePool | undefined;
  role: ResourceRole | null;
  apiEditor: ApiConnectionSummary | null | undefined;
  execute: (job: () => Promise<ModelResourceCatalog>) => Promise<ModelResourceCatalog>;
  action: (job: () => Promise<ModelResourceCatalog>) => void;
  savePool: (
    patch: Partial<Pick<RolePool, 'members' | 'defaultModelEntryId' | 'strategy'>>,
  ) => void;
  addMember: (id: string, catalog: ModelResourceCatalog) => Promise<void>;
  setApiEditor: (value: ApiConnectionSummary | null | undefined) => void;
  setModelEditor: (
    value: { connection: ApiConnectionSummary; model?: ModelEntrySummary } | null,
  ) => void;
  setAddApiId: (value: string) => void;
  setMemoryProjects: (value: Array<{ id: string; name: string }>) => void;
  setError: (value: string) => void;
}

function removeModel(ports: ResourceActionPorts, model: ModelEntrySummary, inPool: boolean) {
  if (inPool) {
    const members = ports.pool!.members.filter((item) => item.modelEntryId !== model.id);
    ports.savePool({
      members,
      defaultModelEntryId:
        ports.pool!.defaultModelEntryId === model.id ? null : ports.pool!.defaultModelEntryId,
    });
  } else
    ports.action(() =>
      window.horae.deleteModelEntry({ id: model.id, expectedRevision: model.revision }),
    );
}

async function saveApi(ports: ResourceActionPorts, input: SaveApiConnectionInput) {
  const next = await ports.execute(() => window.horae.saveApiConnection(input));
  ports.setApiEditor(undefined);
  const connection = next.connections.find((item) => item.id === input.id);
  if (connection && !ports.apiEditor) {
    ports.setAddApiId(connection.id);
    ports.setModelEditor({ connection });
  }
}

async function saveModel(ports: ResourceActionPorts, input: SaveModelEntryInput) {
  const next = await ports.execute(() => window.horae.saveModelEntry(input));
  ports.setModelEditor(null);
  if (ports.role && input.id) {
    try {
      await ports.addMember(input.id, next);
    } catch {
      ports.setError(t('模型已保存，加入角色未完成，请从已有模型选择。'));
    }
  }
}

function loadMemoryProjects(ports: ResourceActionPorts) {
  const generation = ++ports.memoryRequest.current;
  void window.horae.listNavigation({ includeArchived: false }).then(
    (value) => {
      if (generation === ports.memoryRequest.current) ports.setMemoryProjects(value.projects);
    },
    (error) => {
      if (generation === ports.memoryRequest.current) ports.setError(String(error));
    },
  );
}

export function createResourceActions(ports: ResourceActionPorts) {
  return {
    removeModel: (model: ModelEntrySummary, inPool: boolean) => removeModel(ports, model, inPool),
    removeApi: (connection: ApiConnectionSummary) =>
      ports.action(() =>
        window.horae.deleteApiConnection({
          id: connection.id,
          expectedRevision: connection.revision,
        }),
      ),
    saveApi: (input: SaveApiConnectionInput) => saveApi(ports, input),
    saveModel: (input: SaveModelEntryInput) => saveModel(ports, input),
    loadMemoryProjects: () => loadMemoryProjects(ports),
  };
}
