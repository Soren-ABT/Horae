import { t } from '../../i18n.js';
import { type RevisionDiff } from './revision-diff-types.js';
import { useRef } from 'react';
import { PanelReadOwner } from '../../panel-read-owner.js';
import { taskReadIdentity } from '../../task-read-identity.js';
import { useEffect, useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import type {
  ChangeFile,
  ListChangeSetsView,
} from '../../../../../../packages/contracts/src/review.js';
import { toast } from '../../ui/toast.js';
import { readWorkspaceFilePair } from '../../workspace-file-read.js';
import { fileTabForChange } from '../../workspace-presentation.js';
export type ChangesPanelProps = {
  task: UserTaskView;
  busy: string;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
  onFiles: () => void;
  variant?: 'changes' | 'files';
  active?: boolean;
};
export function useChangesPanelController({
  task,
  busy,
  perform,
  onFiles,
  variant = 'changes',
  active = true,
}: ChangesPanelProps) {
  const taskId = task.view.task.id;
  const scopeIdentity = taskReadIdentity(task.view.task);
  const [view, setView] = useState<ListChangeSetsView | null>(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<ChangeFile | null>(null);
  const [diff, setDiff] = useState<{
    key: string;
    before: string;
    after: string;
    truncated: boolean;
  } | null>(null);
  const [diffBusy, setDiffBusy] = useState(false);
  const [diffError, setDiffError] = useState('');
  const listReads = useRef<PanelReadOwner<ListChangeSetsView> | null>(null);
  const diffReads = useRef<PanelReadOwner<RevisionDiff> | null>(null);
  const displayedRevision = useRef<string | null>(null);
  useEffect(() => {
    const lists = new PanelReadOwner<ListChangeSetsView>();
    const diffs = new PanelReadOwner<RevisionDiff>();
    listReads.current = lists;
    diffReads.current = diffs;
    displayedRevision.current = null;
    setView(null);
    setSelected(null);
    setDiff(null);
    setDiffBusy(false);
    setDiffError('');
    return () => {
      lists.dispose();
      diffs.dispose();
    };
  }, [scopeIdentity]);
  useEffect(() => {
    if (!active) return;
    setError('');
    void listReads.current?.select(
      taskId,
      () => window.horae.listChangeSets({ taskId, limit: 20 }),
      (next) => {
        setView(next);
        const revision = changeHead(next)?.revisionHash ?? null;
        if (displayedRevision.current === revision) return;
        displayedRevision.current = revision;
        diffReads.current?.clear();
        setSelected(null);
        setDiff(null);
        setDiffBusy(false);
        setDiffError('');
      },
      (failure) => setError(failure instanceof Error ? failure.message : t('无法读取变更')),
    );
  }, [active, scopeIdentity, task.view.task.revision, task.workspace?.revisionHash]);
  const head = changeHead(view);
  const choose = async (file: ChangeFile) => {
    if (!head) return;
    setSelected(file);
    setDiffError('');
    const key = head.revisionHash + ':' + file.path;
    if (diff?.key === key) return;
    setDiffBusy(true);
    setDiff(null);
    await diffReads.current?.select(
      key,
      async () => {
        const [after, before] = await readWorkspaceFilePair(
          taskId,
          fileTabForChange(file.path, head),
        );
        return {
          key,
          before: before && !before.missing ? before.text : '',
          after: after.missing ? '' : after.text,
          truncated: Boolean(before?.truncated) || after.truncated,
        };
      },
      (value) => {
        setDiff(value);
        setDiffBusy(false);
      },
      (failure) => {
        setDiffError(failure instanceof Error ? failure.message : t('无法读取差异'));
        setDiffBusy(false);
      },
    );
  };
  const undo = () => {
    if (!head || !view?.head) return;
    const target = head.parentRevisionHash;
    if (!target) return;
    if (
      !globalThis.confirm(
        t('撤销这次修改？ 工作副本将恢复为修改前的内容，并生成一个新版本；当前内容仍留在历史里。'),
      )
    )
      return;
    void perform('revert-change-set', async () => {
      await window.horae.revertChangeSet({
        taskId,
        expectedRevision: task.view.task.revision,
        expectedHead: view.head!,
        revisionHash: target,
        reason: '从变更侧栏撤销最后一次修改',
      });
      toast({ title: t('已撤销这次修改'), tone: 'success' });
    });
  };
  return {
    task,
    busy,
    onFiles,
    variant,
    view,
    error,
    selected,
    diff,
    diffBusy,
    diffError,
    head,
    choose,
    undo,
  };
}

function changeHead(view: ListChangeSetsView | null) {
  return (
    view?.changeSets.find((item) => item.revisionHash === view.head) ?? view?.changeSets[0] ?? null
  );
}
