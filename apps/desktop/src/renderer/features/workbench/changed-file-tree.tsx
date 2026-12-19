import { t } from '../../i18n.js';
import { useId, useMemo, useRef, useState } from 'react';
import type { ChangeFile, ChangeSetView } from '../../../../../../packages/contracts/src/review.js';
import { Icon } from '../../icons.js';
import { buildTree, treeChildren, TreeNodeRow, type FileTreeEntry } from './change-tree.js';

export function ChangedFileTree({
  change,
  selected,
  onSelect,
}: {
  change: ChangeSetView;
  selected: string | null;
  onSelect: (file: ChangeFile) => void;
}) {
  return (
    <WorkbenchFileTree
      files={change.files}
      title={t('已更改的文件')}
      hiddenFiles={change.hiddenFiles}
      selected={selected}
      onSelect={onSelect}
    />
  );
}

export function WorkbenchFileTree<T extends FileTreeEntry>({
  files,
  title,
  selected,
  onSelect,
  hiddenFiles = 0,
  hasMore = false,
  pending = false,
  onFilter,
}: {
  files: T[];
  title: string;
  selected: string | null;
  onSelect: (file: T) => void;
  hiddenFiles?: number;
  hasMore?: boolean;
  pending?: boolean;
  onFilter?: (active: boolean) => void;
}) {
  const [query, setQuery] = useState('');
  const [groupOpen, setGroupOpen] = useState(true);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [matchesCollapsed, setMatchesCollapsed] = useState(new Set<string>());
  const filter = useRef<HTMLInputElement>(null);
  const id = useId();
  const search = query.trim().toLowerCase();
  const tree = useMemo(
    () =>
      buildTree(search ? files.filter((file) => file.path.toLowerCase().includes(search)) : files),
    [files, search],
  );
  const updateQuery = (value: string) => {
    setQuery(value);
    onFilter?.(!!value.trim());
    setMatchesCollapsed(new Set());
    setGroupOpen(true);
  };
  const toggle = (path: string) =>
    (search ? setMatchesCollapsed : setCollapsed)((old) => {
      const next = new Set(old);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  return (
    <>
      <div className="bench-filter">
        <Icon name="search" size={15} />
        <input
          ref={filter}
          aria-label={t('筛选文件')}
          placeholder={t('筛选文件…')}
          value={query}
          onChange={(event) => updateQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              event.stopPropagation();
              updateQuery('');
            }
          }}
        />
        {query && (
          <button
            type="button"
            aria-label={t('清除筛选')}
            onClick={() => {
              updateQuery('');
              filter.current?.focus();
            }}
          >
            <Icon name="close" size={13} />
          </button>
        )}
      </div>
      <button
        className="bench-tree-heading"
        type="button"
        aria-expanded={groupOpen}
        aria-controls={id}
        onClick={() => setGroupOpen(!groupOpen)}
      >
        <Icon name={groupOpen ? 'chevron-down' : 'chevron'} size={13} />
        {title}
        <span>
          {files.length + hiddenFiles}
          {hasMore ? '+' : ''}
        </span>
      </button>
      <div className="bench-tree-rows" id={id} hidden={!groupOpen}>
        {treeChildren(tree).map((node) => (
          <TreeNodeRow
            key={node.path}
            node={node}
            depth={0}
            collapsed={search ? matchesCollapsed : collapsed}
            onToggle={toggle}
            selected={selected}
            onSelect={onSelect}
            showStatus
          />
        ))}
        {!tree.children.size && (
          <p className="bench-note" role="status">
            {pending
              ? search
                ? t('正在筛选项目文件…')
                : t('正在读取项目目录…')
              : search
                ? hasMore
                  ? t('已加载的文件中没有匹配项')
                  : t('没有匹配的文件')
                : hasMore
                  ? t('可继续加载项目文件')
                  : t('没有文件')}
          </p>
        )}
        {hiddenFiles > 0 && (
          <p className="bench-note">
            {t('另有')} {hiddenFiles} {t('个文件未列出')}
          </p>
        )}
      </div>
    </>
  );
}
