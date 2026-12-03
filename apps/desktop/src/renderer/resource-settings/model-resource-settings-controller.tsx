import { createResourceActions } from './resource-actions.js';
import { useEffect, useRef, useState } from 'react';
import type {
  ApiConnectionSummary,
  ModelEntrySummary,
  ModelResourceCatalog,
  ResourcePreferences,
  ResourceRole,
  RolePool,
} from '../../../../../packages/contracts/src/model-resources.js';
import { resourceError } from './resource-presentation.js';
export type ModelResourceSettingsProps = {
  catalog: ModelResourceCatalog;
  onChange: (catalog: ModelResourceCatalog) => void;
  enabled: boolean;
  section?: 'pools' | 'connections';
};
export function useModelResourceSettingsController({
  catalog,
  onChange,
  enabled,
  section = 'pools',
}: ModelResourceSettingsProps) {
  const [role, setRole] = useState<ResourceRole | null>(null);
  const [apiEditor, setApiEditor] = useState<ApiConnectionSummary | null | undefined>();
  const [modelEditor, setModelEditor] = useState<{
    connection: ApiConnectionSummary;
    model?: ModelEntrySummary;
  } | null>(null);
  const [addModelId, setAddModelId] = useState('');
  const [addApiId, setAddApiId] = useState('');
  const [bulkConnection, setBulkConnection] = useState<ApiConnectionSummary | null>(null);
  const [bulk, setBulk] = useState('');
  const [bulkStatus, setBulkStatus] = useState('');
  const [memoryProjects, setMemoryProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const catalogRequest = useRef(0);
  useEffect(() => {
    catalogRequest.current += 1;
    return () => {
      catalogRequest.current += 1;
    };
  }, [bulkConnection?.id, section]);
  const pool = catalog.pools.find((item) => item.role === role);
  const memberIds = pool?.members.map((item) => item.modelEntryId) ?? [];
  const execute = async (job: () => Promise<ModelResourceCatalog>) => {
    if (pending.current) throw new Error('RESOURCE_SAVE_PENDING');
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await job();
      onChange(next);
      return next;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const action = (job: () => Promise<ModelResourceCatalog>) =>
    void execute(job).catch((e) => setError(resourceError(e)));
  const savePool = (
    patch: Partial<Pick<RolePool, 'members' | 'defaultModelEntryId' | 'strategy'>>,
  ) => {
    if (!role) return;
    action(() =>
      window.horae.saveRolePool({
        role,
        expectedRevision: pool?.revision ?? 0,
        members: pool?.members ?? [],
        defaultModelEntryId: pool?.defaultModelEntryId ?? null,
        strategy: pool?.strategy ?? 'FIXED',
        ...patch,
      }),
    );
  };
  const savePreferences = (patch: Partial<Omit<ResourcePreferences, 'revision'>>) => {
    const { revision, ...preferences } = catalog.preferences;
    action(() =>
      window.horae.saveResourcePreferences({
        ...preferences,
        ...patch,
        expectedRevision: revision,
      }),
    );
  };
  const addMember = async (modelEntryId: string, current: ModelResourceCatalog) => {
    if (!role) return;
    const currentPool = current.pools.find((item) => item.role === role);
    if (currentPool?.members.some((member) => member.modelEntryId === modelEntryId)) return;
    await execute(() =>
      window.horae.saveRolePool({
        role,
        expectedRevision: currentPool?.revision ?? 0,
        members: [...(currentPool?.members ?? []), { modelEntryId }],
        defaultModelEntryId: currentPool?.defaultModelEntryId ?? modelEntryId,
        strategy: currentPool?.strategy ?? 'FIXED',
      }),
    );
  };
  const commands = createResourceActions({
    pool,
    role,
    apiEditor,
    bulkConnection,
    bulk,
    catalogRequest,
    execute,
    action,
    savePool,
    addMember,
    setApiEditor,
    setModelEditor,
    setAddApiId,
    setBulkConnection,
    setBulk,
    setBulkStatus,
    setMemoryProjects,
    setError,
  });
  return {
    ...commands,
    catalog,
    onChange,
    enabled,
    section,
    role,
    setRole,
    apiEditor,
    setApiEditor,
    modelEditor,
    setModelEditor,
    addModelId,
    setAddModelId,
    addApiId,
    setAddApiId,
    bulkConnection,
    setBulkConnection,
    bulk,
    setBulk,
    bulkStatus,
    setBulkStatus,
    memoryProjects,
    setMemoryProjects,
    error,
    setError,
    busy,
    catalogRequest,
    pool,
    memberIds,
    execute,
    action,
    savePool,
    savePreferences,
    addMember,
  };
}
