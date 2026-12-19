import { t } from '../../i18n.js';
import { useEffect, useState } from 'react';
import type { ChangeSetView } from '../../../../../../packages/contracts/src/review.js';
import type { WorkspaceFileTab } from '../../workspace-presentation.js';
import { ChangedFileTree } from './changed-file-tree.js';

export function useRevisionFileList(taskId: string, file: WorkspaceFileTab, visible: boolean) {
  const [change, setChange] = useState<ChangeSetView | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!visible || change || error || file.sequence === undefined) return;
    let live = true;
    void window.horae
      .listChangeSets({
        taskId,
        limit: 1,
        beforeSequence: file.sequence + 1,
        ...(file.revisionCount && file.parentRevisionHash
          ? { range: { base: file.parentRevisionHash, end: file.revisionHash } }
          : {}),
      })
      .then((page) => {
        if (!live) return;
        const found = page.changeSets.find((set) => set.revisionHash === file.revisionHash);
        if (found) setChange(found);
        else setError(t('无法读取此版本的文件列表'));
      })
      .catch((failure: unknown) => {
        if (live) setError(failure instanceof Error ? failure.message : t('无法读取文件列表'));
      });
    return () => {
      live = false;
    };
  }, [
    taskId,
    file.revisionHash,
    file.parentRevisionHash,
    file.revisionCount,
    file.sequence,
    visible,
    change,
    error,
  ]);
  return { change, error, retry: () => setError('') };
}

export function RevisionFileTree({
  list,
  selected,
  onSelect,
}: {
  list: ReturnType<typeof useRevisionFileList>;
  selected: string;
  onSelect: (path: string) => void;
}) {
  const { change, error, retry } = list;
  if (error)
    return (
      <p className="bench-note" role="alert">
        {error}
        <button type="button" onClick={retry}>
          {t('重新读取')}
        </button>
      </p>
    );
  if (!change) return <p className="bench-note">{t('正在读取文件列表…')}</p>;
  return (
    <ChangedFileTree change={change} selected={selected} onSelect={(next) => onSelect(next.path)} />
  );
}
