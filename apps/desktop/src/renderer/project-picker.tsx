import { t } from './i18n.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { NavigationProject } from '../../../../packages/contracts/src/navigation.js';
import { Icon } from './icons.js';
import { selectedProject } from './project-selection.js';
import { menuIndex, menuOwnsKey } from './ui/menu-navigation.js';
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
  const selected = selectedProject(projects, selectedId) ?? undefined;
  const changed =
    pending && pendingRevision !== undefined && selected?.revision !== pendingRevision;
  const unresolved = !!selectedId && (!selected || changed);
  const locked = pending || busy;
  const normalized = query.trim().toLocaleLowerCase();
  const matches =
    !open || locked
      ? []
      : projects.filter((project) => {
          if (project.deletedAt) return false;
          if (!normalized) return true;
          const primary = project.roots.find((source) => source.id === project.primaryRootId);
          return [project.name, primary?.label ?? '', primary?.path ?? '']
            .join('\n')
            .toLocaleLowerCase()
            .includes(normalized);
        });
  const label = unresolved
    ? pending
      ? t('原提交项目待核对')
      : t('项目待核对')
    : (selected?.name ?? (pending ? t('原提交不关联项目') : t('选择项目')));
  useEffect(() => {
    if (locked) setOpen(false);
  }, [locked]);
  useLayoutEffect(() => {
    if (!open || locked) return;
    search.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, locked]);
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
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
        if (locked || !menuOwnsKey(event)) return;
        if (!open) {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            event.stopPropagation();
            setQuery('');
            setOpen(true);
          }
          return;
        }
        if (event.key === 'Enter' && event.target === search.current) {
          event.preventDefault();
          event.stopPropagation();
          const first = matches[0];
          if (!event.repeat && normalized && first) {
            if (matches.length === 1) act(() => onSelect(first.id));
            else
              root.current
                ?.querySelector<HTMLButtonElement>('.project-picker-list button')
                ?.focus();
          }
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) close();
          return;
        }
        focusPickerAction(event, event.target === search.current);
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="project-picker-trigger has-tip"
        aria-label={pending ? label : t('选择项目')}
        aria-description={unresolved && !pending ? label : undefined}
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
          <small>
            {pendingRevision !== undefined ? `原提交 v${pendingRevision}` : t('原提交')}
          </small>
        )}
        <span className="composer-tip" role="tooltip" aria-hidden="true">
          {t('更改此聊天的项目')}
        </span>
      </button>
      {open && !locked && (
        <div id={id} className="project-picker-panel" role="dialog" aria-label={t('选择项目')}>
          <div className="project-picker-search">
            <Icon name="search" size={15} />
            <input
              ref={search}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('搜索项目')}
              aria-label={t('搜索项目')}
            />
            {query && (
              <button
                type="button"
                aria-label={t('清除项目搜索')}
                onClick={() => {
                  setQuery('');
                  search.current?.focus();
                }}
              >
                <Icon name="close" size={14} />
              </button>
            )}
          </div>
          <ProjectOptions
            matches={matches}
            selected={selected}
            selectedId={selectedId}
            filtered={!!normalized}
            act={act}
            onSelect={onSelect}
            onCreate={onCreate}
            onManage={onManage}
          />
        </div>
      )}
    </div>
  );
}

function ProjectOptions({
  matches,
  selected,
  selectedId,
  filtered,
  act,
  onSelect,
  onCreate,
  onManage,
}: {
  matches: NavigationProject[];
  selected: NavigationProject | undefined;
  selectedId: string | null;
  filtered: boolean;
  act: (action: () => void) => void;
  onSelect: (id: string | null) => void;
  onCreate: () => void;
  onManage: (project: NavigationProject) => void;
}) {
  return (
    <>
      <div className="project-picker-list" role="listbox" aria-label={t('可选项目')}>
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
              <span title={primary ? `${primary.label} · ${primary.path}` : t('无主要源')}>
                <strong>{project.name}</strong>
                {primary && (
                  <small dir="auto" aria-hidden="true">
                    {primary.path}
                  </small>
                )}
              </span>
              {selectedId === project.id && (
                <span className="project-picker-check" aria-hidden="true">
                  <Icon name="check" size={15} />
                </span>
              )}
            </button>
          );
        })}
      </div>
      {!matches.length && (
        <p className="project-picker-empty" role="status">
          {filtered ? t('没有匹配的项目') : t('还没有项目')}
        </p>
      )}
      <div className="project-picker-footer">
        <button type="button" data-project-picker-action onClick={() => act(onCreate)}>
          <Icon name="plus" size={16} />
          {t('新建项目')}
        </button>
        <button
          type="button"
          role="option"
          aria-selected={!selectedId}
          data-project-picker-action
          onClick={() => act(() => onSelect(null))}
        >
          <Icon name="close" size={15} />
          {t('不在项目中工作')}
          {!selectedId && (
            <span className="project-picker-check" aria-hidden="true">
              <Icon name="check" size={15} />
            </span>
          )}
        </button>
        {selected && (
          <button
            type="button"
            data-project-picker-action
            onClick={() => act(() => onManage(selected))}
          >
            <Icon name="project-files" size={16} />
            {t('管理当前项目')}
          </button>
        )}
      </div>
    </>
  );
}

function focusPickerAction(event: KeyboardEvent<HTMLDivElement>, inSearch: boolean) {
  if (
    !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) ||
    (inSearch && ['Home', 'End'].includes(event.key))
  )
    return;
  event.preventDefault();
  event.stopPropagation();
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      '[data-project-picker-action]:not(:disabled)',
    ) ?? [],
  );
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  items[menuIndex(event.key, current, items.length)]?.focus();
}
