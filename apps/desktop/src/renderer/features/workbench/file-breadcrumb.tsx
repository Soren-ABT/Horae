import { t } from '../../i18n.js';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Icon } from '../../icons.js';
import { navigateMenu } from '../../ui/menu-navigation.js';
import { buildTree, treeChildren, type FileTreeEntry } from './change-tree.js';
import { FileGlyph } from './file-glyph.js';
import type { ProjectDirectory } from './project-directory.js';
import type { useRevisionFileList } from './revision-file-tree.js';

type RevisionList = ReturnType<typeof useRevisionFileList>;
type BreadcrumbProps = {
  path: string;
  rootLabel: string;
  directory: ProjectDirectory | null;
  revision: RevisionList;
  browsable: boolean;
  visible: boolean;
  onSelect: (path: string) => void;
};

export function FileBreadcrumb({
  path,
  rootLabel,
  directory,
  revision,
  browsable,
  visible,
  onSelect,
}: BreadcrumbProps) {
  const [folder, setFolder] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLElement>(null);
  const origin = useRef<HTMLButtonElement>(null);
  const id = useId();
  const parts = path.split('/');
  useLayoutEffect(() => {
    if (!visible || !strip.current) return;
    const element = strip.current;
    const fit = () => {
      element.scrollLeft = element.scrollWidth;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible, path]);
  useEffect(() => {
    if (!visible) setFolder(null);
    if (folder === null) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setFolder(null);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [visible, folder]);
  const dismiss = () => {
    setFolder(null);
    origin.current?.focus({ preventScroll: true });
  };
  return (
    <div
      className="file-crumbs"
      ref={root}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setFolder(null);
      }}
    >
      <nav
        className="workbench-path bench-pill"
        aria-label={t('文件路径')}
        ref={strip}
        title={path}
      >
        <Icon name="folder" size={15} />
        {[rootLabel, ...parts].map((name, index) => {
          const leaf = index === parts.length;
          const parent = parts.slice(0, leaf ? index - 1 : index).join('/');
          return (
            <span key={index} className="workbench-segment">
              {index > 0 && (
                <span className="workbench-separator" aria-hidden="true">
                  ›
                </span>
              )}
              {browsable ? (
                <button
                  type="button"
                  aria-haspopup="menu"
                  aria-controls={folder === null ? undefined : id}
                  aria-expanded={
                    folder !== null && origin.current?.dataset.segment === String(index)
                  }
                  data-segment={index}
                  aria-current={leaf ? 'page' : undefined}
                  onClick={(event) => {
                    const repeat = origin.current === event.currentTarget && folder !== null;
                    origin.current = event.currentTarget;
                    setFolder(repeat ? null : parent);
                  }}
                >
                  {name}
                </button>
              ) : leaf ? (
                <strong>{name}</strong>
              ) : (
                name
              )}
            </span>
          );
        })}
      </nav>
      {visible && browsable && folder !== null && (
        <DirectoryMenu
          id={id}
          folder={folder}
          path={path}
          rootLabel={rootLabel}
          directory={directory}
          revision={revision}
          onFolder={setFolder}
          dismiss={dismiss}
          onSelect={(next) => {
            dismiss();
            onSelect(next);
          }}
        />
      )}
    </div>
  );
}

const noSubscription = () => () => {};
const noPage = () => null;
function DirectoryMenu({
  id,
  folder,
  path,
  rootLabel,
  directory,
  revision,
  onFolder,
  dismiss,
  onSelect,
}: {
  id: string;
  folder: string;
  onFolder: (path: string) => void;
  dismiss: () => void;
} & Pick<BreadcrumbProps, 'path' | 'rootLabel' | 'directory' | 'revision' | 'onSelect'>) {
  const menu = useRef<HTMLDivElement>(null);
  const page = useSyncExternalStore(
    directory?.subscribe ?? noSubscription,
    directory?.snapshot ?? noPage,
  );
  const files = page?.files ?? revision.change?.files;
  const entries = useMemo(() => {
    const tree = buildTree<FileTreeEntry>(files ?? []);
    let node: typeof tree | undefined = tree;
    for (const part of folder.split('/').filter(Boolean)) node = node?.children.get(part);
    return node ? treeChildren(node) : [];
  }, [files, folder]);
  useEffect(() => {
    if (directory && page && !page.started) void directory.loadMore();
  }, [directory, page]);
  useLayoutEffect(() => {
    const element = menu.current!;
    if (element.contains(document.activeElement) && document.activeElement !== element) return;
    const target =
      element.querySelector<HTMLElement>('[aria-current="location"]') ??
      element.querySelector<HTMLElement>('[data-entry]') ??
      element;
    target.focus({ preventScroll: true });
    if (target !== element) target.scrollIntoView({ block: 'nearest' });
  }, [folder, entries]);
  const go = (next: string) => {
    menu.current?.focus();
    onFolder(next);
  };
  const parent = folder.split('/').slice(0, -1).join('/');
  const error = directory ? page?.error : revision.error;
  const pending = directory ? !page?.started || page.pending : !revision.change && !error;
  return (
    <div
      id={id}
      ref={menu}
      className="crumb-menu"
      role="menu"
      tabIndex={-1}
      aria-label={t('浏览目录')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        } else if (event.key === 'ArrowLeft' && folder) {
          event.preventDefault();
          go(parent);
        } else if (event.key === 'Tab') dismiss();
        else navigateMenu(event);
      }}
    >
      <div className="crumb-menu-heading">
        {folder && (
          <button
            type="button"
            role="menuitem"
            aria-label={t('上一级目录')}
            onClick={() => go(parent)}
          >
            <Icon name="arrow-left" size={14} />
          </button>
        )}
        <span>{folder || rootLabel}</span>
        {!directory && <small>{t('此版本的更改')}</small>}
      </div>
      {entries.map((entry) => {
        const current = entry.path === path || path.startsWith(entry.path + '/');
        return (
          <button
            key={entry.path}
            type="button"
            role="menuitem"
            data-entry
            aria-current={current ? 'location' : undefined}
            onClick={() => (entry.file ? onSelect(entry.path) : go(entry.path))}
          >
            {entry.file ? <FileGlyph path={entry.path} /> : <Icon name="folder" size={16} />}
            <span>{entry.name}</span>
            {entry.file?.status && (
              <abbr
                className={'bench-status is-' + entry.file.status}
                title={
                  { added: t('新增'), modified: t('修改'), deleted: t('删除') }[entry.file.status]
                }
              >
                {{ added: 'A', modified: 'M', deleted: 'D' }[entry.file.status]}
              </abbr>
            )}
            {current ? (
              <small aria-hidden="true">✓</small>
            ) : (
              !entry.file && <Icon name="chevron" size={12} />
            )}
          </button>
        );
      })}
      {pending && <p role="status">{t('正在读取目录…')}</p>}
      {error && <p role="alert">{error}</p>}
      {!pending && !error && !entries.length && (
        <p>{page?.hasMore ? t('当前页未列出此目录的文件') : t('没有可显示的文件')}</p>
      )}
      {!directory && !!revision.change?.hiddenFiles && (
        <p>
          {t('另有')} {revision.change.hiddenFiles} {t('个文件未列出')}
        </p>
      )}
      {(error || page?.hasMore) && (
        <button
          type="button"
          role="menuitem"
          disabled={pending}
          onClick={() => (directory ? void directory.loadMore() : revision.retry())}
        >
          {error ? t('重新读取目录') : t('加载更多文件')}
        </button>
      )}
    </div>
  );
}
