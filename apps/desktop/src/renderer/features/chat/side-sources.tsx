import { fileIcon } from '../../file-icon.js';
import { t } from '../../i18n.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { Icon, type IconName } from '../../icons.js';
import { AttachmentPreview } from '../../attachment-preview.js';
import { viewportOffset } from '../../scroll-geometry.js';
import { KnowledgeDocuments } from '../../knowledge.js';
import { ProjectSnapshotCard, taskProjectCapabilities } from '../../project.js';

type Source = {
  id: string;
  icon: IconName;
  label: string;
  detail: string;
  meta: string;
  active: boolean;
  attachment?: Pick<ComponentProps<typeof AttachmentPreview>['opened'], 'item' | 'createdAt'>;
};

export type SourceRequest = { id: string | null; consume: () => void };

export function sourceItems(task: UserTaskView) {
  const rows: Source[] = [];
  if (task.projectSnapshot) {
    rows.push({
      id: 'project',
      icon: 'folder',
      label: task.projectSnapshot.label,
      detail: task.projectSnapshot.roots?.map((root) => root.path).join(' · ') || t('项目快照'),
      meta: task.projectGrant?.state === 'ACTIVE' ? t('项目') : t('已撤销'),
      active: task.projectGrant?.state === 'ACTIVE',
    });
  }
  if (task.knowledgeCollection) {
    rows.push({
      id: 'knowledge',
      icon: 'library',
      label: task.knowledgeCollection.label,
      detail: t('资料集'),
      meta: task.knowledgeGrant?.state === 'ACTIVE' ? t('资料') : t('已撤销'),
      active: task.knowledgeGrant?.state === 'ACTIVE',
    });
  }
  for (const root of task.workspace?.roots ?? []) {
    rows.push({
      id: 'root-' + root.alias,
      icon: 'folder-open',
      label: root.alias + '/',
      detail: root.path,
      meta: task.workspace?.state === 'ACTIVE' ? t('目录') : t('已停用'),
      active: task.workspace?.state === 'ACTIVE',
    });
  }
  for (const association of task.rootAttachments ?? []) {
    for (const item of association.items) {
      rows.push({
        id: association.id + ':' + item.id,
        icon: fileIcon(item.fileName, item.document.mediaType),
        label: item.fileName,
        detail:
          item.document.mediaType === 'application/pdf'
            ? t('PDF 附件')
            : item.document.mediaType || t('文本附件'),
        meta: association.state === 'ACTIVE' ? t('附件') : t('已撤销'),
        active: association.state === 'ACTIVE',
        attachment: { item, createdAt: association.createdAt },
      });
    }
  }
  return rows;
}

type SourcePosition = { id: string; top: number };

function rowFor(list: HTMLElement | null, id: string | null) {
  return Array.from(list?.querySelectorAll('button') ?? []).find(
    (button) => button.dataset.source === id && !button.disabled,
  );
}

function restoreSourceRow(row: HTMLButtonElement, top: number) {
  const view = row.closest<HTMLElement>('.side-sources-scroll');
  if (!view?.clientHeight) return;
  const room = Math.max(0, view.clientHeight - row.offsetHeight);
  // A direct source request may have opened a row outside the old viewport.
  const desired = top < 0 || top > room ? room / 2 : top;
  view.scrollTop += viewportOffset(view, row.getBoundingClientRect().top) - desired;
  const doc = row.ownerDocument;
  if (!doc.activeElement || doc.activeElement === doc.body) row.focus({ preventScroll: true });
}

function useSourceNavigation(
  sources: Source[],
  request: SourceRequest | null,
  workspaceActive: boolean,
  onFiles: () => void,
) {
  const [selection, setSelection] = useState<
    (SourcePosition & { trigger: HTMLButtonElement }) | null
  >(null);
  const pending = useRef<SourcePosition | 'detail' | undefined>(undefined);
  const back = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const selected = request
    ? undefined
    : sources.find((row) => row.id === selection?.id && row.active);
  function choose(source: Source, trigger: HTMLButtonElement) {
    if (source.id === 'project' && workspaceActive) return onFiles();
    const view = trigger.closest<HTMLElement>('.side-sources-scroll');
    const top = view ? viewportOffset(view, trigger.getBoundingClientRect().top) : 0;
    pending.current = source.attachment ? undefined : 'detail';
    setSelection({ id: source.id, trigger, top });
  }
  useLayoutEffect(() => {
    if (!request) return;
    pending.current = undefined;
    const source = sources.find((row) => row.id === request.id && row.active);
    const trigger = rowFor(list.current, request.id);
    if (source && trigger) choose(source, trigger);
    else setSelection(null);
    request.consume();
  }, [request]);
  useLayoutEffect(() => {
    if (request || !pending.current) return;
    // Consume once. Restoring a hidden tab must leave another editor focused.
    const action = pending.current;
    pending.current = undefined;
    if (action === 'detail') return back.current?.focus({ preventScroll: true });
    const row = rowFor(list.current, action.id);
    if (row) restoreSourceRow(row, action.top);
  }, [request, selection]);
  const close = () => {
    // The attachment preview is a portal and restores its own live trigger.
    if (selection && !selected?.attachment)
      pending.current = { id: selection.id, top: selection.top };
    setSelection(null);
  };
  return { back, list, selection, selected, choose, close };
}

export function SourcesPanel({
  task,
  onAdd,
  onFiles,
  request,
}: {
  task: UserTaskView;
  onAdd: () => void;
  onFiles: () => void;
  request: SourceRequest | null;
}) {
  const sources = sourceItems(task);
  const { back, list, selection, selected, choose, close } = useSourceNavigation(
    sources,
    request,
    task.workspace?.state === 'ACTIVE',
    onFiles,
  );
  const scope = {
    kind: 'TASK' as const,
    taskId: task.view.task.id,
    expectedAuthorizationVersion: task.view.task.authorizationVersion,
  };
  if (selected && !selected.attachment)
    return (
      <section className="side-sources" aria-label={t('来源详情')}>
        <div className="side-sources-scroll">
          <button className="side-back" type="button" data-dock-back ref={back} onClick={close}>
            <Icon name="arrow-left" size={15} />
            {t('返回来源')}
          </button>
          <header className="side-sources-head">
            <div>
              <h2>{selected.label}</h2>
              <small>{selected.detail}</small>
            </div>
          </header>
          {selected.id === 'knowledge' && task.knowledgeCollection ? (
            <KnowledgeDocuments initiallyOpen summary={task.knowledgeCollection} scope={scope} />
          ) : selected.id === 'project' && task.projectSnapshot ? (
            <ProjectSnapshotCard
              snapshot={task.projectSnapshot}
              capabilities={taskProjectCapabilities(task)}
            />
          ) : (
            <button className="side-secondary" type="button" onClick={onFiles}>
              {t('浏览项目文件')}
            </button>
          )}
        </div>
      </section>
    );
  return (
    <div className="side-sources">
      <div className="side-sources-scroll">
        <header className="side-sources-head">
          <div>
            <h2>{t('来源')}</h2>
            <small>{t('{count} 项来源', { count: sources.length })}</small>
          </div>
          <button
            type="button"
            className="side-icon-button"
            aria-label={t('添加来源')}
            onClick={onAdd}
          >
            <Icon name="plus" size={18} />
          </button>
        </header>
        {sources.length === 0 ? (
          <div className="side-empty side-empty-compact">
            <span className="side-empty-icon">
              <Icon name="link" size={22} />
            </span>
            <h3>{t('还没有来源')}</h3>
            <p>{t('项目目录、资料集和附件会出现在这里。')}</p>
            <button type="button" className="side-secondary" onClick={onAdd}>
              {t('添加来源')}
            </button>
          </div>
        ) : (
          <div className="side-source-list" ref={list}>
            {sources.map((source) => (
              <button
                type="button"
                key={source.id}
                className="side-source-row"
                disabled={!source.active}
                data-source={source.id}
                onClick={(event) => choose(source, event.currentTarget)}
              >
                <span className="side-source-icon">
                  <Icon name={source.icon} size={17} />
                </span>
                <span>
                  <strong>{source.label}</strong>
                  <small>{source.detail}</small>
                </span>
                <em>{source.meta}</em>
              </button>
            ))}
          </div>
        )}
      </div>
      <button type="button" className="side-agents-link" onClick={onAdd}>
        {t('管理来源与权限')}
        <Icon name="chevron" size={13} />
      </button>
      {selected?.attachment && selection && (
        <AttachmentPreview
          opened={{ ...selected.attachment, scope, trigger: selection.trigger }}
          onClose={close}
        />
      )}
    </div>
  );
}
