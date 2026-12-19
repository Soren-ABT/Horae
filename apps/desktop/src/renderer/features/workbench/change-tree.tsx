import { t } from '../../i18n.js';
import type { ChangeFile } from '../../../../../../packages/contracts/src/review.js';
import { Icon } from '../../icons.js';
import { FileGlyph } from './file-glyph.js';

export type FileTreeEntry = Pick<ChangeFile, 'path'> &
  Partial<Pick<ChangeFile, 'status' | 'added' | 'removed' | 'lines'>>;
export type TreeNode<T extends FileTreeEntry> = {
  name: string;
  path: string;
  children: Map<string, TreeNode<T>>;
  file?: T;
};

export function buildTree<T extends FileTreeEntry>(files: T[]): TreeNode<T> {
  const root: TreeNode<T> = { name: '', path: '', children: new Map() };
  for (const file of files) {
    const parts = file.path.split('/').filter(Boolean);
    let node = root;
    parts.forEach((part, index) => {
      const path = parts.slice(0, index + 1).join('/');
      let child = node.children.get(part);
      if (!child) {
        child = { name: part, path, children: new Map() };
        node.children.set(part, child);
      }
      if (index === parts.length - 1) child.file = file;
      node = child;
    });
  }
  return root;
}

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export function treeChildren<T extends FileTreeEntry>(node: TreeNode<T>) {
  return [...node.children.values()].sort(
    (left, right) =>
      Number(right.children.size > 0) - Number(left.children.size > 0) ||
      byName.compare(left.name, right.name),
  );
}

export function TreeNodeRow<T extends FileTreeEntry>({
  node,
  depth,
  collapsed,
  onToggle,
  selected,
  onSelect,
  showStatus = false,
}: {
  node: TreeNode<T>;
  depth: number;
  collapsed: Set<string>;
  onToggle: (path: string) => void;
  selected: string | null;
  onSelect: (file: T, button: HTMLButtonElement) => void;
  showStatus?: boolean;
}) {
  const isFolder = node.children.size > 0;
  if (isFolder) {
    const open = !collapsed.has(node.path);
    return (
      <>
        <button
          type="button"
          className="side-tree-folder"
          style={{ paddingLeft: 8 + depth * 14 }}
          aria-expanded={open}
          onClick={() => onToggle(node.path)}
        >
          <Icon name={open ? 'chevron-down' : 'chevron'} size={12} />
          <Icon name="folder" size={15} />
          <span>{node.name}</span>
        </button>
        {open &&
          treeChildren(node).map((child) => (
            <TreeNodeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              collapsed={collapsed}
              onToggle={onToggle}
              selected={selected}
              onSelect={onSelect}
              showStatus={showStatus}
            />
          ))}
      </>
    );
  }
  const file = node.file!;
  return (
    <button
      type="button"
      className={'side-tree-file' + (selected === file.path ? ' is-selected' : '')}
      style={{ paddingLeft: 22 + depth * 14 }}
      title={file.path}
      aria-current={selected === file.path ? 'location' : undefined}
      onClick={(event) => onSelect(file, event.currentTarget)}
    >
      <FileGlyph path={file.path} />
      <span>{node.name}</span>
      <small>
        {!!file.added && <span className="is-added">+{file.added}</span>}
        {!!file.removed && <span className="is-removed">-{file.removed}</span>}
        {file.lines === 'limit' && <span className="is-muted">{t('大')}</span>}
        {showStatus && file.status && (
          <abbr
            className={'bench-status is-' + file.status}
            title={{ added: t('新增'), modified: t('修改'), deleted: t('删除') }[file.status]}
          >
            {{ added: 'A', modified: 'M', deleted: 'D' }[file.status]}
          </abbr>
        )}
      </small>
    </button>
  );
}
