import { useEffect, useRef, useState } from 'react';
import type { UserResearchView } from '../../../../packages/contracts/src/research.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import { blankDraft, readDraft, saveDraft, type LocalDraft } from './research-draft.js';
export function useResearchDraft(task: UserTaskView, data: UserResearchView | null) {
  const taskId = task.view.task.id;
  const [stored] = useState(() => readDraft(taskId));
  const [local, setLocal] = useState<LocalDraft | null>(stored.value);
  const [storageError, setStorageError] = useState(stored.error);
  const [rebaseConfirmed, setRebaseConfirmed] = useState(false);
  const baseKey = JSON.stringify([
    data?.policy?.revision,
    data?.dossier?.id,
    data?.dossier?.revision,
    task.view.task.inputVersion,
    task.view.task.contractVersion,
    task.view.task.authorizationVersion,
    task.view.task.ownerEpoch,
  ]);
  const localRef = useRef(local);
  localRef.current = local;
  useEffect(() => {
    if (!data?.policy || localRef.current?.dirty || (!localRef.current && stored.error)) return;
    if (localRef.current?.baseKey === baseKey) return;
    setLocal({
      version: 1,
      taskId,
      dossierId: data.dossier?.id ?? crypto.randomUUID(),
      baseKey,
      dirty: false,
      draft: data.draft ?? blankDraft(),
      advanced: '',
      advancedEdited: false,
    });
  }, [data, taskId, baseKey, stored.error]);
  useEffect(() => {
    setRebaseConfirmed(false);
  }, [baseKey]);
  useEffect(() => {
    if (!local) return;
    setStorageError(saveDraft(taskId, local));
  }, [local, taskId]);
  const staleDraft = !!local && local.baseKey !== baseKey;

  return {
    local,
    setLocal,
    localRef,
    storageError,
    setStorageError,
    rebaseConfirmed,
    setRebaseConfirmed,
    baseKey,
    staleDraft,
  };
}
