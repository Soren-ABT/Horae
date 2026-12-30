import { t } from './i18n.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { RegisteredAttachmentPicker } from './attachments-ui-picker.js';
import {
  ATTACHMENT_LIMITS,
  AttachmentPreparationSchema,
  type AttachmentPreparation,
  type PreparedAttachmentItem,
  type AttachmentSelection,
  type AttachmentAssociation,
} from '../../../../packages/contracts/src/attachments.js';

import { AttachmentPreview, type OpenAttachment } from './attachment-preview.js';
import { fileIcon } from './file-icon.js';
import { Icon } from './icons.js';
import {
  readAttachmentDraft,
  saveAttachmentDraft,
  attachmentSelections,
  entriesFromSelections,
  hasUnsubmittedAttachments,
  restoreSubmittedAttachments,
  withoutSubmittedAttachments,
  type AttachmentDraftEntry,
} from './attachment-draft.js';
import './attachments-ui.css';

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));
const unsentMessage = (count?: number) => (count ? t('{count} 个附件暂留草稿', { count }) : '');
const unreadableDrop = (error: unknown) =>
  error !== null &&
  typeof error === 'object' &&
  'code' in error &&
  error.code === 'ATTACHMENT_DROP_UNREADABLE';
const activeStates = new Set(['CAPTURING', 'PREPARING', 'CANCELLING']);
const statusNames: Record<AttachmentPreparation['state'], string> = {
  CAPTURING: '捕获中',
  PREPARING: '准备中',
  CANCELLING: '正在取消',
  RECOVERY_REQUIRED: '需要恢复',
  READY: '可附加',
  PARTIAL: '部分文件失败',
  FAILED: '准备失败',
  CANCELLED: '已取消',
};
type RegisteredDocuments = NonNullable<AttachmentDraftEntry['documents']>;

function useBrowserAttachment(scope: string, receive: (entries: AttachmentDraftEntry[]) => void) {
  const onDraft = useEffectEvent(receive);
  useEffect(() => {
    const sync = () => {
      const updated = readAttachmentDraft(scope);
      if (!updated.error) onDraft(updated.entries);
    };
    const apply = (e: Event) => {
      if ((e as CustomEvent<string>).detail === scope) sync();
    };
    // A retained chat has no listener while another screen is visible.
    sync();
    window.addEventListener('horae-browser-attachment', apply);
    return () => window.removeEventListener('horae-browser-attachment', apply);
  }, [scope]);
}

function useAttachmentPreparationReads(
  requestKey: string,
  pollRevision: number,
  receive: (id: string, job: AttachmentPreparation | null) => void,
  setError: (message: string) => void,
) {
  const apply = useEffectEvent(receive);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const query = async () => {
      let again = false;
      for (const requestId of requestKey.split('|').filter(Boolean)) {
        try {
          const job = await window.horae.getAttachmentPreparation({ requestId });
          if (!current) return;
          apply(requestId, job);
          if (job && activeStates.has(job.state)) again = true;
        } catch (error) {
          if (current) setError(t('附件状态核对失败：{reason}', { reason: failure(error) }));
        }
      }
      if (current && again) timer = setTimeout(() => void query(), 1200);
    };
    void query();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [requestKey, pollRevision, setError]);
}

function validatePreparation(requestId: string, raw: AttachmentPreparation | null) {
  const job = raw === null ? null : AttachmentPreparationSchema.parse(raw);
  if (
    job &&
    (job.requestId !== requestId || (job.manifest && job.manifest.requestId !== requestId))
  )
    throw new Error(t('附件准备回执身份不匹配。'));
  return job;
}

function useAttachmentOperation() {
  const [pending, setPending] = useState(false);
  const operation = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    // The picker may have finished while React suspended a hidden chat.
    setPending(operation.current);
    return () => {
      alive.current = false;
    };
  }, []);
  return { pending, setPending, operation, alive };
}

function discardHiddenPlaceholder(scope: string, requestId: string) {
  // The previous refs may predate new browser attachments or a reopened task.
  const { entries, error } = readAttachmentDraft(scope);
  if (error) return;
  const next = entries.filter(
    (item) =>
      item.requestId !== requestId || item.documents || item.manifestHash || item.selectedItemIds,
  );
  if (next.length !== entries.length && !saveAttachmentDraft(scope, next))
    window.dispatchEvent(new CustomEvent('horae-browser-attachment', { detail: scope }));
}

export function useAttachmentDraft(scope: string) {
  const [initial] = useState(() => readAttachmentDraft(scope));
  const [entries, setEntries] = useState(initial.entries);
  const refs = useRef(entries);
  const [jobs, setJobs] = useState<Record<string, AttachmentPreparation | null>>({});
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const [error, setError] = useState(initial.error);
  const [storageError, setStorageError] = useState(initial.error);
  const [pickerOpen, setPickerOpen] = useState(false);
  const { pending, setPending, operation, alive } = useAttachmentOperation();
  const [pollRevision, setPollRevision] = useState(0);
  const commit = (next: AttachmentDraftEntry[]) => {
    const issue = saveAttachmentDraft(scope, next);
    if (issue) {
      setStorageError(issue);
      setError(issue);
      return false;
    }
    refs.current = next;
    setEntries(next);
    setStorageError('');
    setError('');
    return true;
  };
  const receive = (requestId: string, raw: AttachmentPreparation | null) => {
    if (!alive.current || !refs.current.some((entry) => entry.requestId === requestId)) return;
    const job = validatePreparation(requestId, raw);
    const prior = jobsRef.current[requestId];
    // A pre-begin read can arrive after the confirmed preparation response.
    // Durable preparations are not deleted by a draft removal.
    if (!job && prior) return;
    if (job && prior && prior.revision > job.revision) return;
    jobsRef.current = { ...jobsRef.current, [requestId]: job };
    setJobs(jobsRef.current);
    if (job) {
      const entry = refs.current.find((item) => item.requestId === requestId)!;
      if (entry.selectedItemIds === null || (!entry.manifestHash && job.manifestHash))
        commit(
          refs.current.map((item) =>
            item.requestId === requestId
              ? {
                  ...item,
                  selectedItemIds: item.selectedItemIds ?? job.items.map((file) => file.id).sort(),
                  manifestHash: item.manifestHash ?? job.manifestHash,
                }
              : item,
          ),
        );
    }
  };
  useBrowserAttachment(scope, (entries) => {
    if (JSON.stringify(refs.current) === JSON.stringify(entries)) return;
    refs.current = entries;
    setEntries(entries);
    setPollRevision((v) => v + 1);
  });
  useAttachmentPreparationReads(
    entries.map((entry) => entry.requestId).join('|'),
    pollRevision,
    receive,
    setError,
  );
  const invoke = async (
    entry: AttachmentDraftEntry,
    action: 'prepare' | 'cancel' | 'resume' | 'query',
    source?: 'drop',
  ) => {
    if (operation.current) return;
    operation.current = true;
    setPending(true);
    setError('');
    try {
      const job = jobsRef.current[entry.requestId];
      const result =
        action === 'query'
          ? await window.horae.getAttachmentPreparation({ requestId: entry.requestId })
          : action === 'prepare'
            ? entry.documents
              ? await window.horae.prepareRegisteredAttachments({
                  requestId: entry.requestId,
                  documents: entry.documents,
                })
              : await window.horae.prepareAttachments({
                  requestId: entry.requestId,
                  ...(source ? { source } : {}),
                })
            : job && action === 'cancel'
              ? await window.horae.cancelAttachmentPreparation({
                  requestId: entry.requestId,
                  expectedRevision: job.revision,
                })
              : job
                ? await window.horae.resumeAttachmentPreparation({
                    requestId: entry.requestId,
                    expectedRevision: job.revision,
                  })
                : null;
      if (action === 'prepare' && !result && !entry.documents) {
        if (alive.current)
          commit(refs.current.filter((item) => item.requestId !== entry.requestId));
        else discardHiddenPlaceholder(scope, entry.requestId);
        return;
      }
      if (!alive.current) return;
      receive(entry.requestId, result);
      // Polling is read-only. A successful explicit action can begin a new active interval.
      if (result && activeStates.has(result.state)) setPollRevision((old) => old + 1);
    } catch (error) {
      if (alive.current) {
        if (source && unreadableDrop(error)) {
          commit(refs.current.filter((item) => item.requestId !== entry.requestId));
          setError(failure(error));
        } else {
          setError(t('未确认附件操作结果，原请求已保留：{reason}', { reason: failure(error) }));
        }
      }
    } finally {
      operation.current = false;
      if (alive.current) setPending(false);
    }
  };
  const add = (documents?: RegisteredDocuments, source?: 'drop') => {
    if (operation.current) return false;
    if (storageError) {
      setError(storageError);
      return false;
    }
    if (refs.current.length >= 16) {
      setError(t('每条消息最多添加 16 组来源，合计最多 16 个文件。'));
      return false;
    }
    const entry: AttachmentDraftEntry = {
      requestId: crypto.randomUUID(),
      selectedItemIds: null,
      manifestHash: null,
      ...(documents ? { documents } : {}),
    };
    if (!commit([...refs.current, entry])) return false;
    void invoke(entry, 'prepare', source);
    return true;
  };
  const resolved = attachmentSelections(entries, jobs);
  return {
    entries,
    jobs,
    pending,
    error,
    storageError,
    pickerOpen,
    setPickerOpen,
    selections: resolved.selections,
    ready: !storageError && !resolved.error && !pending,
    hasItems: entries.length > 0,
    reason: storageError || resolved.error || unsentMessage(resolved.unsent),
    addFiles: () => void add(),
    addDroppedFiles: (count: number) => {
      if (count > ATTACHMENT_LIMITS.filesPerSelection)
        setError(
          t('一次最多添加 {count} 个文件。', { count: ATTACHMENT_LIMITS.filesPerSelection }),
        );
      else if (count > 0) add(undefined, 'drop');
    },
    addRegistered: (docs: RegisteredDocuments) => add(docs),
    retry: (entry: AttachmentDraftEntry) => void invoke(entry, 'query'),
    prepare: (entry: AttachmentDraftEntry) => void invoke(entry, 'prepare'),
    cancel: (entry: AttachmentDraftEntry) => void invoke(entry, 'cancel'),
    resume: (entry: AttachmentDraftEntry) => void invoke(entry, 'resume'),
    remove: (requestId: string, itemId?: string) => {
      const next = refs.current.flatMap((entry) => {
        if (entry.requestId !== requestId) return [entry];
        const ids = itemId ? entry.selectedItemIds?.filter((id) => id !== itemId) : [];
        return ids?.length ? [{ ...entry, selectedItemIds: ids }] : [];
      });
      commit(next);
    },
    clear: () => commit([]),
    restore: (selections: AttachmentSelection[]) => commit(entriesFromSelections(selections)),
    recoverRejected: (selections: AttachmentSelection[]) => {
      if (selections.length === 0) return true;
      const next = restoreSubmittedAttachments(refs.current, selections);
      return next !== null && commit(next);
    },
    hasUnsubmitted: (selections: AttachmentSelection[]) =>
      hasUnsubmittedAttachments(refs.current, jobsRef.current, selections),
    consume: (selections: AttachmentSelection[]) => {
      const next = withoutSubmittedAttachments(refs.current, selections);
      return JSON.stringify(next) === JSON.stringify(refs.current) || commit(next);
    },
  };
}
export type AttachmentDraftController = ReturnType<typeof useAttachmentDraft>;

export function attachmentActions({ pending, addFiles, setPickerOpen }: AttachmentDraftController) {
  return [
    {
      command: 'attach',
      label: t('添加文件'),
      description: t('PDF、UTF-8 文本、代码和数据'),
      icon: 'paperclip' as const,
      action: addFiles,
      disabled: pending,
    },
    {
      command: 'library',
      label: t('从资料空间选择'),
      description: t('仅附加所选文档'),
      icon: 'library' as const,
      action: () => setPickerOpen(true),
      disabled: pending,
      dividerAfter: true,
    },
  ];
}

function AttachmentIdentity({ item }: { item: PreparedAttachmentItem }) {
  const size = item.originalSize;
  const length =
    size < 1024
      ? size + ' B'
      : size < 1048576
        ? (size / 1024).toFixed(1) + ' KiB'
        : (size / 1048576).toFixed(1) + ' MiB';
  const pdf = item.document.mediaType === 'application/pdf';
  return (
    <>
      <span className="attachment-format" aria-hidden="true">
        <Icon name={fileIcon(item.fileName, item.document.mediaType)} size={17} />
      </span>
      <span className="attachment-identity">
        <span dir="auto">{item.fileName}</span>
        <small aria-hidden="true">
          {pdf ? 'PDF' : t('文本')} · {length}
        </small>
      </span>
    </>
  );
}

export function AttachmentComposer({
  controller,
  disabled = false,
  frozen,
}: {
  controller: AttachmentDraftController;
  disabled?: boolean;
  frozen?: AttachmentSelection[];
}) {
  const [opened, setOpened] = useState<OpenAttachment | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const removeFocused = (action: () => void) => {
    action();
    queueMicrotask(() => root.current?.closest('form')?.querySelector('textarea')?.focus());
  };
  const hasDraftEntries = !disabled && controller.entries.length > 0;
  const hasFeedback = !disabled && !!(controller.error || controller.reason);
  const hasPicker = controller.pickerOpen && !disabled;
  if (!frozen?.length && !hasDraftEntries && !hasFeedback && !hasPicker && !opened) return null;
  return (
    <div ref={root}>
      {frozen?.length ? (
        <div className="attachment-frozen">
          <FrozenAttachments selections={frozen} />
        </div>
      ) : null}
      {hasDraftEntries && (
        <div
          className="attachment-strip"
          aria-label={frozen?.length ? t('下一条草稿附件') : t('草稿附件')}
        >
          {controller.entries.flatMap((entry) => {
            const job = controller.jobs[entry.requestId];
            if (!job)
              return [
                <div className="attachment-chip" key={entry.requestId}>
                  <button type="button" disabled>
                    <Icon name="paperclip" size={14} />
                    <span>{t('待核对的附件')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={controller.pending}
                    onClick={() => controller.retry(entry)}
                  >
                    {t('核对')}
                  </button>
                  {job === null && (
                    <button
                      type="button"
                      disabled={controller.pending}
                      onClick={() => controller.prepare(entry)}
                    >
                      {t('重试选择')}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={t('移除待核对附件')}
                    onClick={() => removeFocused(() => controller.remove(entry.requestId))}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>,
              ];
            const ids = entry.selectedItemIds ?? job.items.map((item) => item.id);
            const chips = ids.map((id) => {
              const item = job.items.find((item) => item.id === id),
                prepared = job.manifest?.items.find((item) => item.id === id);
              return (
                <div
                  className={'attachment-chip' + (item?.state === 'FAILED' ? ' is-failed' : '')}
                  key={entry.requestId + id}
                  title={item?.diagnostics.join('\n')}
                >
                  <button
                    type="button"
                    disabled={!prepared || !job.manifestHash}
                    title={prepared?.fileName}
                    onClick={(event) =>
                      prepared &&
                      job.manifestHash &&
                      setOpened({
                        item: prepared,
                        scope: {
                          kind: 'ATTACHMENT',
                          requestId: entry.requestId,
                          manifestHash: job.manifestHash,
                          itemId: id,
                        },
                        createdAt: job.createdAt,
                        trigger: event.currentTarget,
                      })
                    }
                  >
                    {prepared ? (
                      <AttachmentIdentity item={prepared} />
                    ) : (
                      <>
                        <Icon name="paperclip" size={14} />
                        <span>{item?.fileName ?? t('来源身份待核对')}</span>
                      </>
                    )}
                  </button>
                  {!prepared && (
                    <small>
                      {item?.state === 'FAILED'
                        ? item.kind === 'UNSUPPORTED'
                          ? t('不支持此格式')
                          : t('读取失败')
                        : t(statusNames[job.state])}
                    </small>
                  )}
                  <button
                    type="button"
                    aria-label={t('移除附件 {name}', { name: item?.fileName ?? id })}
                    onClick={() => removeFocused(() => controller.remove(entry.requestId, id))}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>
              );
            });
            if (job.allowedActions.cancel || job.allowedActions.resume)
              chips.push(
                <span className="attachment-status" key={entry.requestId + 'control'}>
                  {job.allowedActions.cancel && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={controller.pending}
                      onClick={() => controller.cancel(entry)}
                    >
                      {t('取消准备')}
                    </button>
                  )}
                  {job.allowedActions.resume && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={controller.pending}
                      onClick={() => controller.resume(entry)}
                    >
                      {t('恢复附件准备')}
                    </button>
                  )}
                </span>,
              );
            return chips;
          })}
        </div>
      )}
      {!disabled && (controller.error || controller.reason) && (
        <p className="attachment-status" role="status">
          {controller.error || controller.reason}
          {controller.storageError && (
            <button type="button" className="text-button" onClick={controller.clear}>
              {t('明确清除附件草稿记录')}
            </button>
          )}
        </p>
      )}
      {controller.pickerOpen && !disabled && (
        <RegisteredAttachmentPicker
          onClose={() => controller.setPickerOpen(false)}
          onSelect={(docs) => {
            if (controller.addRegistered(docs)) controller.setPickerOpen(false);
          }}
        />
      )}
      {opened && <AttachmentPreview opened={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}
function FrozenAttachments({ selections }: { selections: AttachmentSelection[] }) {
  const [jobs, setJobs] = useState<Record<string, AttachmentPreparation | null>>({}),
    [error, setError] = useState('');
  const [opened, setOpened] = useState<OpenAttachment | null>(null);
  useEffect(() => {
    let current = true;
    void Promise.all(
      selections.map(async (selection) => {
        const job = await window.horae.getAttachmentPreparation({ requestId: selection.requestId });
        if (
          job &&
          (job.requestId !== selection.requestId || job.manifestHash !== selection.manifestHash)
        )
          throw new Error(t('冻结附件清单不匹配。'));
        return [selection.requestId, job] as const;
      }),
    )
      .then((rows) => {
        if (current) {
          setJobs(Object.fromEntries(rows));
          setError('');
        }
      })
      .catch((e) => {
        if (current) setError(failure(e));
      });
    return () => {
      current = false;
    };
  }, [JSON.stringify(selections)]);
  return (
    <>
      <div className="attachment-strip" aria-label={t('已冻结附件')}>
        {selections.flatMap((selection) =>
          selection.selectedItemIds.map((id) => {
            const job = jobs[selection.requestId],
              item = job?.manifest?.items.find((item) => item.id === id);
            return (
              <div className="attachment-chip" key={selection.requestId + id}>
                <button
                  type="button"
                  disabled={!item}
                  title={item?.fileName}
                  onClick={(event) =>
                    item &&
                    job &&
                    setOpened({
                      item,
                      scope: {
                        kind: 'ATTACHMENT',
                        requestId: selection.requestId,
                        manifestHash: selection.manifestHash,
                        itemId: id,
                      },
                      createdAt: job.createdAt,
                      trigger: event.currentTarget,
                    })
                  }
                >
                  {item ? (
                    <AttachmentIdentity item={item} />
                  ) : (
                    <span>{job === undefined ? t('正在读取附件…') : t('附件暂不可用')}</span>
                  )}
                </button>
              </div>
            );
          }),
        )}
      </div>
      {error && (
        <p className="attachment-status" role="status">
          {error}
        </p>
      )}
      {opened && <AttachmentPreview opened={opened} onClose={() => setOpened(null)} />}
    </>
  );
}

export function AttachmentHistory({
  associations,
  taskId,
  authorizationVersion,
  onRevoke,
  revokeDisabled = false,
}: {
  associations?: AttachmentAssociation[] | undefined;
  taskId: string;
  authorizationVersion: number;
  onRevoke?: (association: AttachmentAssociation) => void;
  revokeDisabled?: boolean;
}) {
  const [opened, setOpened] = useState<OpenAttachment | null>(null);
  useEffect(
    () => setOpened(null),
    [taskId, authorizationVersion, JSON.stringify(associations?.map((a) => [a.id, a.state]))],
  );
  if (!associations?.length) return null;
  return (
    <div className="attachment-history">
      {associations.map((association) => (
        <div key={association.id}>
          <div className="attachment-strip" aria-label={t('消息附件')}>
            {association.items.map((item) => (
              <div className="attachment-chip" key={item.id}>
                <button
                  type="button"
                  disabled={association.state !== 'ACTIVE'}
                  title={item.fileName}
                  onClick={(event) =>
                    setOpened({
                      item,
                      scope: {
                        kind: 'TASK',
                        taskId,
                        expectedAuthorizationVersion: authorizationVersion,
                      },
                      createdAt: association.createdAt,
                      trigger: event.currentTarget,
                    })
                  }
                >
                  <AttachmentIdentity item={item} />
                </button>
                <small>{association.state === 'ACTIVE' ? t('已附加') : t('访问已撤销')}</small>
              </div>
            ))}
          </div>
          {association.state === 'ACTIVE' && onRevoke && (
            <details className="attachment-status">
              <summary>{t('附件访问')}</summary>
              <button
                className="text-button"
                type="button"
                disabled={revokeDisabled}
                onClick={() => onRevoke(association)}
              >
                {t('撤销这条消息的附件访问')}
              </button>
              <span>{t('保留历史出处和原件，不删除文件。')}</span>
            </details>
          )}
        </div>
      ))}
      {opened && <AttachmentPreview opened={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}
