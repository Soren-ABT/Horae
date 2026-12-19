import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import type { z } from 'zod';
import type {
  NavigationProject,
  NavigationRoot,
  ConversationRecord,
  UpdateConversationInputSchema,
} from '../../../../packages/contracts/src/navigation.js';
import { Icon } from './icons.js';
import { SESSION_TITLE_LIMIT } from '../../../../packages/contracts/src/protocol-primitives.js';
import { ConversationLabel } from './conversation-label.js';
import {
  ConversationPreview,
  ConversationQuickAction,
  useConversationPreview,
} from './conversation-hover.js';
import { SidebarMenu } from './ui/sidebar-menu.js';

function useCloseProjectEditor(close: () => void) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [close]);
}

export function ProjectEditor({
  project,
  onClose,
  onSave,
  onPickRoot,
  busy,
}: {
  project: NavigationProject | null;
  onClose: () => void;
  onSave: (value: {
    name: string;
    roots: NavigationRoot[];
    primaryRootId: string | null;
  }) => Promise<void>;
  onPickRoot: () => Promise<Omit<NavigationRoot, 'id'> | null>;
  busy: boolean;
}) {
  const [name, setName] = useState(project?.name ?? '');
  const [roots, setRoots] = useState(project?.roots ?? []);
  const [primary, setPrimary] = useState(project?.primaryRootId ?? null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  useCloseProjectEditor(onClose);
  return (
    <div
      className="dialog-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label={project ? t('编辑项目') : t('创建项目')}
        className="project-dialog"
        onKeyDown={(event) => {
          if (event.key !== 'Tab') return;
          const elements = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]',
            ),
          );
          const first = elements[0],
            last = elements.at(-1);
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <header>
          <h2>{project ? t('编辑项目') : t('创建项目')}</h2>
          <button className="icon-button" aria-label={t('关闭项目编辑')} onClick={onClose}>
            ×
          </button>
        </header>
        <label>
          {t('名称')}
          <input
            autoFocus
            value={name}
            maxLength={256}
            placeholder={t('给项目起个名字')}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className="section-heading">
          <h3>{t('源文件夹')}</h3>
          <span>{t('主要文件夹决定默认快照')}</span>
        </div>
        <div className="project-root-list">
          {roots.map((root) => (
            <div key={root.id} className="project-root-row">
              <Icon name="folder" />
              <div>
                <strong>{root.label}</strong>
                <small title={root.path}>{root.path}</small>
                <small>
                  {root.snapshotId ? t('快照已注册') : t('仅目录引用 · 不能供模型读取')}
                </small>
              </div>
              <button
                className={'text-button' + (primary === root.id ? ' selected' : '')}
                aria-pressed={primary === root.id}
                onClick={() => setPrimary(root.id)}
              >
                {primary === root.id ? t('主要') : t('设为主要')}
              </button>
              <button
                className="icon-button"
                aria-label={t('移除源') + ' ' + root.label}
                onClick={() => {
                  setRoots((old) => old.filter((x) => x.id !== root.id));
                  if (primary === root.id)
                    setPrimary(roots.find((x) => x.id !== root.id)?.id ?? null);
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
        <button
          className="text-button add-source"
          disabled={adding || roots.length >= 16}
          onClick={() => {
            setAdding(true);
            setError('');
            void onPickRoot()
              .then((value) => {
                if (value) {
                  const root = { ...value, id: crypto.randomUUID() };
                  setRoots((old) => [...old, root]);
                  setPrimary((old) => old ?? root.id);
                }
              })
              .catch((e) => setError(e instanceof Error ? e.message : t('添加源失败')))
              .finally(() => setAdding(false));
          }}
        >
          <Icon name="plus" size={17} />
          {adding ? t('正在导入…') : t('添加源文件夹')}
        </button>
        <p className="form-note">
          {t('只有主要文件夹的已注册快照进入新聊天。其他源保留组织引用，添加目录不扩大任务权限。')}
        </p>
        {error && (
          <p role="alert" className="model-reason">
            {error}
          </p>
        )}
        <footer>
          <button className="text-button" onClick={onClose}>
            {t('取消')}
          </button>
          <button
            className="primary-button"
            disabled={!name.trim() || adding || busy}
            onClick={() => void onSave({ name: name.trim(), roots, primaryRootId: primary })}
          >
            {t('保存')}
          </button>
        </footer>
      </section>
    </div>
  );
}
export const conversationDragType = 'application/x-horae-sidebar-chat';
export type ConversationReorder = {
  dropBefore(sourceId: string): void;
  up?: () => void;
  down?: () => void;
};
export function ConversationActions({
  conversation,
  reorder,
  project,
  current,
  onUpdate,
  onSelect,
}: {
  conversation: ConversationRecord;
  reorder?: ConversationReorder | undefined;
  project: NavigationProject | undefined;
  current: boolean;
  onUpdate: (input: z.input<typeof UpdateConversationInputSchema>) => Promise<void>;
  onSelect: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(conversation.title);
  const preview = useConversationPreview();
  const togglePinned = () =>
    void onUpdate({
      taskId: conversation.taskId,
      expectedRevision: conversation.revision,
      pinned: !conversation.pinned,
    });
  const toggleArchived = () =>
    void onUpdate({
      taskId: conversation.taskId,
      expectedRevision: conversation.revision,
      archived: !conversation.archived,
    });
  return (
    <>
      {renaming ? (
        <form
          className="rename-chat"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim())
              void onUpdate({
                taskId: conversation.taskId,
                expectedRevision: conversation.revision,
                title: name.trim(),
              }).then(() => setRenaming(false));
          }}
        >
          <input
            aria-label={t('聊天名称')}
            value={name}
            maxLength={SESSION_TITLE_LIMIT}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setRenaming(false);
            }}
          />
          <button className="icon-button" type="submit" aria-label={t('保存聊天名称')}>
            ✓
          </button>
        </form>
      ) : (
        <button
          className="conversation-name"
          draggable={!!reorder}
          onDragStart={
            reorder &&
            ((event) => {
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData(conversationDragType, conversation.taskId);
            })
          }
          onPointerEnter={preview.enterTitle}
          onPointerLeave={preview.leave}
          onPointerDown={preview.close}
          onKeyDown={preview.close}
          onClick={onSelect}
          aria-current={current ? 'page' : undefined}
          aria-label={conversation.title}
        >
          <ConversationLabel title={conversation.title} nativeTooltip={false} />
        </button>
      )}
      {!renaming && (
        <>
          <ConversationPreview hover={preview} conversation={conversation} project={project} />
          <div className="conversation-quick-actions">
            <ConversationQuickAction
              icon="pin"
              label={conversation.pinned ? t('取消置顶聊天') : t('置顶聊天')}
              onClick={togglePinned}
            />
            <ConversationQuickAction
              icon="archive"
              label={conversation.archived ? t('取消归档聊天') : t('归档聊天')}
              onClick={toggleArchived}
            />
          </div>
        </>
      )}
      <SidebarMenu
        label={t('聊天菜单') + ' ' + conversation.title}
        menuLabel={t('聊天操作')}
        actions={[
          {
            label: t('重命名'),
            run: () => {
              setName(conversation.title);
              setRenaming(true);
            },
          },
          {
            label: conversation.pinned ? t('取消置顶') : t('置顶'),
            run: togglePinned,
          },
          ...(reorder?.up ? [{ label: t('向上移动'), run: reorder.up }] : []),
          ...(reorder?.down ? [{ label: t('向下移动'), run: reorder.down }] : []),
          {
            label: conversation.archived ? t('取消归档') : t('归档'),
            description: t('归档后仍可找回，进行中的任务会继续。'),
            run: toggleArchived,
          },
        ]}
      />
    </>
  );
}
