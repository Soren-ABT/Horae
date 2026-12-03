import { useEffect, useId, useRef, useState } from 'react';
import type { NavigationProject } from '../../../../packages/contracts/src/navigation.js';
import { Icon } from './icons.js';
import './project-picker.css';

export function ProjectPicker({
  projects,
  selectedId,
  pending = false,
  pendingRevision,
  busy = false,
  onSelect,
  onCreate,
  onManage,
}: {
  projects: NavigationProject[];
  selectedId: string | null;
  pending?: boolean;
  pendingRevision?: number;
  busy?: boolean;
  onSelect: (id: string | null) => void;
  onCreate: () => void;
  onManage: (project: NavigationProject) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const id = useId();
  const available = projects.filter((project) => !project.deletedAt);
  const selected = available.find((project) => project.id === selectedId);
  const changed =
    pending && pendingRevision !== undefined && selected?.revision !== pendingRevision;
  const unresolved = pending && !!selectedId && (!selected || changed);
  const locked = pending || busy;
  const normalized = query.trim().toLocaleLowerCase();
  const matches = available.filter((project) => {
    const primary = project.roots.find((source) => source.id === project.primaryRootId);
    return [project.name, primary?.label ?? '', primary?.path ?? '']
      .join('\n')
      .toLocaleLowerCase()
      .includes(normalized);
  });
  const label = unresolved
    ? '原提交项目待核对'
    : (selected?.name ?? (pending ? '原提交不关联项目' : '选择项目'));
  useEffect(() => {
    if (locked) setOpen(false);
  }, [locked]);
  useEffect(() => {
    if (!open || locked) return;
    search.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, locked]);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const act = (action: () => void) => {
    if (locked) return;
    close();
    action();
  };
  return (
    <div
      className="project-picker"
      ref={root}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (!open) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        const inSearch = event.target === search.current;
        if (
          !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) ||
          (inSearch && ['Home', 'End'].includes(event.key))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const items = Array.from(
          root.current?.querySelectorAll<HTMLButtonElement>(
            '[data-project-picker-action]:not(:disabled)',
          ) ?? [],
        );
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : current === -1
                ? event.key === 'ArrowDown'
                  ? 0
                  : items.length - 1
                : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="project-picker-trigger has-tip"
        aria-label={pending ? label : '选择项目'}
        aria-haspopup="dialog"
        aria-expanded={open && !locked}
        aria-controls={open && !locked ? id : undefined}
        disabled={locked}
        onClick={() => {
          setQuery('');
          setOpen((value) => !value);
        }}
      >
        <Icon name="folder" size={17.5} />
        <span>{label}</span>
        {pending && (
          <small>{pendingRevision !== undefined ? `原提交 v${pendingRevision}` : '原提交'}</small>
        )}
        <span className="composer-tip" role="tooltip" aria-hidden="true">
          更改此聊天的项目
        </span>
      </button>
      {open && !locked && (
        <div id={id} className="project-picker-panel" role="dialog" aria-label="选择项目">
          <div className="project-picker-search">
            <Icon name="search" size={15} />
            <input
              ref={search}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索项目"
              aria-label="搜索项目"
            />
            {query && (
              <button
                type="button"
                aria-label="清除项目搜索"
                onClick={() => {
                  setQuery('');
                  search.current?.focus();
                }}
              >
                ×
              </button>
            )}
          </div>
          <div className="project-picker-list" role="listbox" aria-label="可选项目">
            {matches.map((project) => {
              const primary = project.roots.find((source) => source.id === project.primaryRootId);
              return (
                <button
                  type="button"
                  key={project.id}
                  role="option"
                  aria-selected={selectedId === project.id}
                  data-project-picker-action
                  onClick={() => act(() => onSelect(project.id))}
                >
                  <Icon name="folder" size={16} />
                  <span title={primary ? `${primary.label} · ${primary.path}` : '无主要源'}>
                    <strong>{project.name}</strong>
                  </span>
                  {selectedId === project.id && (
                    <span className="project-picker-check" aria-hidden="true">
                      ✓
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {!matches.length && (
            <p className="project-picker-empty" role="status">
              {normalized ? '没有匹配的项目' : '还没有项目，创建后可选择主要源文件夹。'}
            </p>
          )}
          <div className="project-picker-footer">
            <button type="button" data-project-picker-action onClick={() => act(onCreate)}>
              <Icon name="plus" size={16} />
              新建项目
            </button>
            <button
              type="button"
              role="option"
              aria-selected={!selectedId}
              data-project-picker-action
              onClick={() => act(() => onSelect(null))}
            >
              <Icon name="close" size={15} />
              不在项目中工作
              {!selectedId && (
                <span className="project-picker-check" aria-hidden="true">
                  ✓
                </span>
              )}
            </button>
            {selected && (
              <button
                type="button"
                data-project-picker-action
                onClick={() => act(() => onManage(selected))}
              >
                <Icon name="settings" size={16} />
                管理当前项目
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
