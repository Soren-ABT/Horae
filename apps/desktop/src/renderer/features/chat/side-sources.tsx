import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { Icon, type IconName } from '../../icons.js';
import { AttachmentPreview } from '../../attachments-ui.js';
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
      detail: task.projectSnapshot.roots?.map((root) => root.path).join(' · ') || '项目快照',
      meta: task.projectGrant?.state === 'ACTIVE' ? '项目' : '已撤销',
      active: task.projectGrant?.state === 'ACTIVE',
    });
  }
  if (task.knowledgeCollection) {
    rows.push({
      id: 'knowledge',
      icon: 'copy',
      label: task.knowledgeCollection.label,
      detail: '资料集',
      meta: task.knowledgeGrant?.state === 'ACTIVE' ? '资料' : '已撤销',
      active: task.knowledgeGrant?.state === 'ACTIVE',
    });
  }
  for (const root of task.workspace?.roots ?? []) {
    rows.push({
      id: 'root-' + root.alias,
      icon: 'folder',
      label: root.alias + '/',
      detail: root.path,
      meta: task.workspace?.state === 'ACTIVE' ? '目录' : '已停用',
      active: task.workspace?.state === 'ACTIVE',
    });
  }
  for (const association of task.rootAttachments ?? []) {
    for (const item of association.items) {
      rows.push({
        id: association.id + ':' + item.id,
        icon: 'file',
        label: item.fileName,
        detail:
          item.document.mediaType === 'application/pdf'
            ? 'PDF 附件'
            : item.document.mediaType || '文本附件',
        meta: association.state === 'ACTIVE' ? '附件' : '已撤销',
        active: association.state === 'ACTIVE',
        attachment: { item, createdAt: association.createdAt },
      });
    }
  }
  return rows;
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
  const [selection, setSelection] = useState<{ id: string; trigger: HTMLButtonElement } | null>(
    null,
  );
  const back = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const selected = request
    ? undefined
    : sources.find((row) => row.id === selection?.id && row.active);
  const scope = {
    kind: 'TASK' as const,
    taskId: task.view.task.id,
    expectedAuthorizationVersion: task.view.task.authorizationVersion,
  };
  function choose(source: Source, trigger: HTMLButtonElement) {
    if (source.id === 'project' && task.workspace?.state === 'ACTIVE') return onFiles();
    setSelection({ id: source.id, trigger });
  }
  useLayoutEffect(() => {
    if (!request) return;
    const source = sources.find((row) => row.id === request.id && row.active);
    const trigger = Array.from(list.current?.querySelectorAll('button') ?? []).find(
      (button) => button.dataset.source === request.id,
    );
    if (source && trigger) choose(source, trigger);
    else setSelection(null);
    request.consume();
  }, [request]);
  useLayoutEffect(() => {
    if (selected && !selected.attachment) back.current?.focus();
  }, [selected?.id]);
  const close = () => {
    setSelection(null);
    requestAnimationFrame(() =>
      Array.from(list.current?.querySelectorAll('button') ?? [])
        .find((button) => button.dataset.source === selection?.id)
        ?.focus({ preventScroll: true }),
    );
  };
  if (selected && !selected.attachment)
    return (
      <section className="side-sources" aria-label="来源详情">
        <div className="side-sources-scroll">
          <button className="side-back" type="button" data-dock-back ref={back} onClick={close}>
            <Icon name="arrow-left" size={15} />
            返回来源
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
              浏览项目文件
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
            <h2>来源</h2>
            <small>{sources.length} 项来源</small>
          </div>
          <button type="button" className="side-icon-button" aria-label="添加来源" onClick={onAdd}>
            <Icon name="plus" size={18} />
          </button>
        </header>
        {sources.length === 0 ? (
          <div className="side-empty side-empty-compact">
            <span className="side-empty-icon">
              <Icon name="link" size={22} />
            </span>
            <h3>还没有来源</h3>
            <p>项目目录、资料集和附件会出现在这里。</p>
            <button type="button" className="side-secondary" onClick={onAdd}>
              添加来源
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
        管理来源与权限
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
