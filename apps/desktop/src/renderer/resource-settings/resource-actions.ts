import type { FormEvent, RefObject } from 'react';
import type {
  ApiConnectionSummary,
  ModelEntrySummary,
  ModelResourceCatalog,
  ResourceRole,
  RolePool,
  SaveApiConnectionInput,
  SaveModelEntryInput,
} from '../../../../../packages/contracts/src/model-resources.js';
import { resourceError } from './resource-presentation.js';

interface ResourceActionPorts {
  pool: RolePool | undefined;
  role: ResourceRole | null;
  apiEditor: ApiConnectionSummary | null | undefined;
  bulkConnection: ApiConnectionSummary | null;
  bulk: string;
  catalogRequest: RefObject<number>;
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
  setBulkConnection: (value: ApiConnectionSummary | null) => void;
  setBulk: (value: string) => void;
  setBulkStatus: (value: string) => void;
  setMemoryProjects: (value: Array<{ id: string; name: string }>) => void;
  setError: (value: string) => void;
}

function removeModel(ports: ResourceActionPorts, model: ModelEntrySummary, inPool: boolean) {
  if (inPool) {
    const members = ports.pool!.members.filter((item) => item.modelEntryId !== model.id);
    ports.savePool({
      members,
      defaultModelEntryId:
        ports.pool!.defaultModelEntryId === model.id
          ? (members[0]?.modelEntryId ?? null)
          : ports.pool!.defaultModelEntryId,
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
      ports.setError('模型已保存，加入角色未完成，请从已有模型选择。');
    }
  }
}

function importBulk(ports: ResourceActionPorts, event: FormEvent) {
  event.preventDefault();
  const connection = ports.bulkConnection;
  if (!connection) return;
  const models = [
    ...new Set(
      ports.bulk
        .split(/[\n,，]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  if (!models.length) return;
  void ports
    .execute(() =>
      window.horae.importModelEntries({
        apiConnectionId: connection.id,
        expectedApiRevision: connection.revision,
        models,
        roles: ports.role ? [ports.role] : [],
      }),
    )
    .then(() => ports.setBulkConnection(null))
    .catch((error) => ports.setError(resourceError(error)));
}

function fetchBulk(ports: ResourceActionPorts) {
  const connection = ports.bulkConnection;
  if (!connection) return;
  const request = ++ports.catalogRequest.current;
  ports.setBulkStatus('读取中…');
  void window.horae
    .fetchModelCatalog({ apiConnectionId: connection.id, expectedRevision: connection.revision })
    .then((result) => {
      if (request !== ports.catalogRequest.current) return;
      if (result.status === 'AVAILABLE') {
        ports.setBulk(result.models.join('\n'));
        ports.setBulkStatus('选择需要的模型后添加');
      } else ports.setBulkStatus('此连接暂不提供模型列表，可手动填写。');
    })
    .catch(() => {
      if (request === ports.catalogRequest.current) ports.setBulkStatus('读取未完成，可手动填写。');
    });
}

function loadMemoryProjects(ports: ResourceActionPorts) {
  const generation = ports.catalogRequest.current;
  void window.horae.listNavigation({ includeArchived: false }).then(
    (value) => {
      if (generation === ports.catalogRequest.current) ports.setMemoryProjects(value.projects);
    },
    (error) => {
      if (generation === ports.catalogRequest.current) ports.setError(String(error));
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
    importBulk: (event: FormEvent) => importBulk(ports, event),
    fetchBulk: () => fetchBulk(ports),
    loadMemoryProjects: () => loadMemoryProjects(ports),
  };
}
