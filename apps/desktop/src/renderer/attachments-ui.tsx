import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AttachmentPreparationSchema,
  type AttachmentPreparation,
  type AttachmentSelection,
  type AttachmentAssociation,
  type PreparedAttachmentItem,
} from '../../../../packages/contracts/src/attachments.js';
import type { KnowledgeLibraryPage } from '../../../../packages/contracts/src/knowledge-library.js';
import type { KnowledgeReaderScope } from './features/library/pdf-reader.js';
import { KnowledgeDocumentPreview } from './features/library/knowledge-library.js';
import { Icon } from './icons.js';
import {
  readAttachmentDraft,
  saveAttachmentDraft,
  attachmentSelections,
  entriesFromSelections,
  withoutSubmittedAttachments,
  type AttachmentDraftEntry,
} from './attachment-draft.js';
import './attachments-ui.css';

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));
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
    const apply = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== scope) return;
      const updated = readAttachmentDraft(scope);
      if (!updated.error) {
        onDraft(updated.entries);
      }
    };
    window.addEventListener('horae-browser-attachment', apply);
    return () => window.removeEventListener('horae-browser-attachment', apply);
  }, [scope]);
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
  const [pending, setPending] = useState(false);
  const [pollRevision, setPollRevision] = useState(0);
  const operation = useRef(false),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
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
    const job = raw === null ? null : AttachmentPreparationSchema.parse(raw);
    if (
      job &&
      (job.requestId !== requestId || (job.manifest && job.manifest.requestId !== requestId))
    )
      throw new Error('附件准备回执身份不匹配。');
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
    refs.current = entries;
    setEntries(entries);
    setPollRevision((v) => v + 1);
  });
  const requestKey = entries.map((entry) => entry.requestId).join('|');
  useEffect(() => {
    let current = true,
      timer: ReturnType<typeof setTimeout> | undefined;
    const query = async () => {
      let again = false;
      for (const requestId of requestKey.split('|').filter(Boolean)) {
        try {
          const job = await window.horae.getAttachmentPreparation({ requestId });
          if (!current) return;
          receive(requestId, job);
          if (job && activeStates.has(job.state)) again = true;
        } catch (error) {
          if (current) setError('附件状态核对失败：' + failure(error));
        }
      }
      if (current && again) timer = setTimeout(() => void query(), 1200);
    };
    void query();
    return () => {
      current = false;
      if (timer) clearTimeout(timer);
    };
  }, [requestKey, pollRevision]);
  const invoke = async (
    entry: AttachmentDraftEntry,
    action: 'prepare' | 'cancel' | 'resume' | 'query',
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
              : await window.horae.prepareAttachments({ requestId: entry.requestId })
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
      if (!alive.current) return;
      if (action === 'prepare' && !result && !entry.documents)
        commit(refs.current.filter((item) => item.requestId !== entry.requestId));
      else receive(entry.requestId, result);
      // Polling is read-only. A successful explicit action can begin a new active interval.
      if (result && activeStates.has(result.state)) setPollRevision((old) => old + 1);
    } catch (error) {
      if (alive.current) setError('未确认附件操作结果，原请求已保留：' + failure(error));
    } finally {
      operation.current = false;
      if (alive.current) setPending(false);
    }
  };
  const add = (documents?: RegisteredDocuments) => {
    if (operation.current || storageError) return false;
    if (refs.current.length >= 16) {
      setError('每条消息最多添加 16 组来源，合计最多 16 个文件。');
      return false;
    }
    const entry: AttachmentDraftEntry = {
      requestId: crypto.randomUUID(),
      selectedItemIds: null,
      manifestHash: null,
      ...(documents ? { documents } : {}),
    };
    if (!commit([...refs.current, entry])) return false;
    void invoke(entry, 'prepare');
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
    reason: storageError || resolved.error,
    addFiles: () => {
      add();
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
    hasUnsubmitted: (selections: AttachmentSelection[]) =>
      withoutSubmittedAttachments(refs.current, selections).length > 0,
    consume: (selections: AttachmentSelection[]) => {
      const next = withoutSubmittedAttachments(refs.current, selections);
      return JSON.stringify(next) === JSON.stringify(refs.current) || commit(next);
    },
  };
}
export type AttachmentDraftController = ReturnType<typeof useAttachmentDraft>;

type Opened = {
  item: PreparedAttachmentItem;
  scope: KnowledgeReaderScope;
  createdAt: string;
  trigger: HTMLElement;
};
export function AttachmentPreview({ opened, onClose }: { opened: Opened; onClose: () => void }) {
  const [host] = useState(
    () =>
      opened.trigger.closest('.chat-workspace') ??
      document.querySelector('.main-pane') ??
      document.body,
  );
  return createPortal(
    <KnowledgeDocumentPreview
      document={opened.item.document}
      collection={{
        id: opened.item.binding.collectionId,
        generationHash: opened.item.binding.generationHash,
        label: opened.item.fileName,
        createdAt: opened.createdAt,
      }}
      scope={opened.scope}
      returnFocus={opened.trigger}
      onClose={onClose}
    />,
    host,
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
  const [opened, setOpened] = useState<Opened | null>(null);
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
          <small>上一条提交待核对 · 文件清单已冻结</small>
          <FrozenAttachments selections={frozen} />
        </div>
      ) : null}
      {hasDraftEntries && (
        <div
          className="attachment-strip"
          aria-label={frozen?.length ? '下一条草稿附件' : '草稿附件'}
        >
          {controller.entries.flatMap((entry) => {
            const job = controller.jobs[entry.requestId];
            if (!job)
              return [
                <div className="attachment-chip" key={entry.requestId}>
                  <button type="button" disabled>
                    <Icon name="paperclip" size={14} />
                    <span>待核对的附件</span>
                  </button>
                  <button
                    type="button"
                    disabled={controller.pending}
                    onClick={() => controller.retry(entry)}
                  >
                    核对
                  </button>
                  {job === null && (
                    <button
                      type="button"
                      disabled={controller.pending}
                      onClick={() => controller.prepare(entry)}
                    >
                      重试选择
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="移除待核对附件"
                    onClick={() => removeFocused(() => controller.remove(entry.requestId))}
                  >
                    ×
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
                    <Icon name="paperclip" size={14} />
                    <span>{item?.fileName ?? '来源身份待核对'}</span>
                  </button>
                  <small>
                    {item?.state === 'FAILED'
                      ? '失败'
                      : prepared
                        ? '可附加'
                        : statusNames[job.state]}
                  </small>
                  <button
                    type="button"
                    aria-label={'移除附件 ' + (item?.fileName ?? id)}
                    onClick={() => removeFocused(() => controller.remove(entry.requestId, id))}
                  >
                    ×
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
                      取消准备
                    </button>
                  )}
                  {job.allowedActions.resume && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={controller.pending}
                      onClick={() => controller.resume(entry)}
                    >
                      恢复附件准备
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
              明确清除附件草稿记录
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
  const [opened, setOpened] = useState<Opened | null>(null);
  useEffect(() => {
    let current = true;
    void Promise.all(
      selections.map(async (selection) => {
        const job = await window.horae.getAttachmentPreparation({ requestId: selection.requestId });
        if (
          job &&
          (job.requestId !== selection.requestId || job.manifestHash !== selection.manifestHash)
        )
          throw new Error('冻结附件清单不匹配。');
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
      <div className="attachment-strip" aria-label="已冻结附件">
        {selections.flatMap((selection) =>
          selection.selectedItemIds.map((id) => {
            const job = jobs[selection.requestId],
              item = job?.manifest?.items.find((item) => item.id === id);
            return (
              <div className="attachment-chip" key={selection.requestId + id}>
                <button
                  type="button"
                  disabled={!item}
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
                  <Icon name="paperclip" size={14} />
                  <span>{item?.fileName ?? '冻结附件 · 待核对'}</span>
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
  const [opened, setOpened] = useState<Opened | null>(null);
  useEffect(
    () => setOpened(null),
    [taskId, authorizationVersion, JSON.stringify(associations?.map((a) => [a.id, a.state]))],
  );
  if (!associations?.length) return null;
  return (
    <div className="attachment-history">
      {associations.map((association) => (
        <div key={association.id}>
          <div className="attachment-strip" aria-label="消息附件">
            {association.items.map((item) => (
              <div className="attachment-chip" key={item.id}>
                <button
                  type="button"
                  disabled={association.state !== 'ACTIVE'}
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
                  <Icon name="paperclip" size={14} />
                  <span>{item.fileName}</span>
                </button>
                <small>{association.state === 'ACTIVE' ? '已附加' : '访问已撤销'}</small>
              </div>
            ))}
          </div>
          {association.state === 'ACTIVE' && onRevoke && (
            <details className="attachment-status">
              <summary>附件访问</summary>
              <button
                className="text-button"
                type="button"
                disabled={revokeDisabled}
                onClick={() => onRevoke(association)}
              >
                撤销这条消息的附件访问
              </button>
              <span>保留历史出处和原件，不删除文件。</span>
            </details>
          )}
        </div>
      ))}
      {opened && <AttachmentPreview opened={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}

function RegisteredAttachmentPicker({
  onClose,
  onSelect,
}: {
  onClose: () => void;
  onSelect: (docs: RegisteredDocuments) => void;
}) {
  const [query, setQuery] = useState(''),
    [page, setPage] = useState<KnowledgeLibraryPage | null>(null),
    [items, setItems] = useState<KnowledgeLibraryPage['items']>([]);
  const [selected, setSelected] = useState<Record<string, RegisteredDocuments[number]>>({});
  const [error, setError] = useState(''),
    [loading, setLoading] = useState(false);
  const panel = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null),
    prior = useRef(document.activeElement as HTMLElement | null),
    generation = useRef(0);
  const selectionKey = (item: RegisteredDocuments[number]) =>
    `${item.collectionId}:${item.generationHash}:${item.documentId}`;
  const close = () => {
    if (prior.current?.isConnected && !prior.current.matches(':disabled')) prior.current.focus();
    onClose();
  };
  useLayoutEffect(() => {
    input.current?.focus();
    const listener = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        close();
      }
      if (event.key === 'Tab') {
        const nodes = Array.from(
          panel.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled),input:not(:disabled),[tabindex="0"]',
          ) ?? [],
        );
        const first = nodes[0],
          last = nodes.at(-1);
        if (
          event.shiftKey &&
          (document.activeElement === first || !panel.current?.contains(document.activeElement))
        ) {
          event.preventDefault();
          last?.focus();
        } else if (
          !event.shiftKey &&
          (document.activeElement === last || !panel.current?.contains(document.activeElement))
        ) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener('keydown', listener, true);
    return () => {
      generation.current++;
      document.removeEventListener('keydown', listener, true);
    };
  }, []);
  const load = async (cursor?: NonNullable<KnowledgeLibraryPage['nextCursor']>) => {
    const token = ++generation.current;
    setLoading(true);
    setError('');
    try {
      const result = await window.horae.queryKnowledgeLibrary({
        query,
        limit: 50,
        ...(cursor ? { cursor } : {}),
      });
      if (token !== generation.current) return;
      setPage(result);
      setItems((old) => (cursor ? [...old, ...result.items] : result.items));
    } catch (e) {
      if (token === generation.current) {
        setError(failure(e));
        setPage(null);
        setItems([]);
      }
    } finally {
      if (token === generation.current) setLoading(false);
    }
  };
  useEffect(() => {
    generation.current++;
    setPage(null);
    setItems([]);
    const timer = setTimeout(() => void load(), 150);
    return () => {
      clearTimeout(timer);
      generation.current++;
    };
  }, [query]);
  return createPortal(
    <div
      className="attachment-picker-overlay"
      data-attachment-picker-open
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        className="attachment-picker"
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="从资料空间选择附件"
      >
        <header>
          <h2>从资料空间选择</h2>
          <button type="button" aria-label="关闭资料选择" onClick={close}>
            ×
          </button>
        </header>
        <input
          ref={input}
          type="search"
          aria-label="搜索可附加资料"
          placeholder="搜索名称与来源"
          value={query}
          maxLength={256}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="attachment-picker-list">
          {items.map((item) => {
            const ref = {
                collectionId: item.collectionId,
                generationHash: item.generationHash,
                documentId: item.id,
              },
              key = selectionKey(ref);
            return (
              <label key={key}>
                <input
                  type="checkbox"
                  aria-label={'选择资料 ' + item.path}
                  checked={!!selected[key]}
                  disabled={!selected[key] && Object.keys(selected).length >= 16}
                  onChange={(event) =>
                    setSelected((old) => {
                      const next = { ...old };
                      if (event.target.checked) next[key] = ref;
                      else delete next[key];
                      return next;
                    })
                  }
                />
                <span>
                  {item.path}
                  <small>
                    {item.collectionLabel} · {item.mediaType === 'application/pdf' ? 'PDF' : '文本'}{' '}
                    · {(item.size / 1024).toFixed(1)} KiB
                  </small>
                </span>
              </label>
            );
          })}
          {!loading && !error && page?.total === 0 && (
            <p className="attachment-status">没有匹配资料。</p>
          )}
          {error && (
            <p role="alert">
              {error}{' '}
              <button type="button" onClick={() => void load()}>
                从头重试
              </button>
            </p>
          )}
          {loading && <p role="status">正在查询资料…</p>}
          {page?.nextCursor && (
            <button type="button" disabled={loading} onClick={() => void load(page.nextCursor!)}>
              更多资料 · {items.length} / {page.total}
            </button>
          )}
        </div>
        <footer>
          <small>已选 {Object.keys(selected).length} / 16 · 只附加所选文档</small>
          <button
            type="button"
            disabled={!Object.keys(selected).length}
            onClick={() => {
              if (prior.current?.isConnected) prior.current.focus();
              onSelect(Object.values(selected));
            }}
          >
            附加所选资料
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
