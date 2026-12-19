import { t } from '../../i18n.js';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type {
  ChangeSetView,
  ListChangeSetsView,
} from '../../../../../../packages/contracts/src/review.js';
import type { WorkspaceFileTab } from '../../workspace-presentation.js';
import { ChangedFileTree } from './changed-file-tree.js';
import { ChangeScope, useChangeHistory } from './change-scope.js';
import { DiffFileSection } from './diff-file-section.js';
import { WorkbenchButton, WorkbenchFrame, WorkbenchMore } from './workbench-frame.js';

export function ChangesWorkbench({
  page,
  latest,
  onOpenFile,
  onUndo,
  busy,
}: {
  page: ListChangeSetsView;
  latest: ChangeSetView;
  onOpenFile: (file: WorkspaceFileTab) => void;
  onUndo: () => void;
  busy: boolean;
}) {
  const history = useChangeHistory(page, latest);
  const revision = history.current;
  const scope = <ChangeScope {...history} />;
  return (
    <RevisionChanges
      revision={revision}
      leading={scope}
      onOpenFile={onOpenFile}
      onUndo={onUndo}
      canUndo={!busy && revision.revisionHash === page.head && !!revision.parentRevisionHash}
    />
  );
}

export function RevisionChanges({
  revision,
  leading,
  onOpenFile,
  onUndo,
  canUndo,
}: {
  revision: ChangeSetView;
  leading: React.ReactNode;
  onOpenFile: (tab: WorkspaceFileTab) => void;
  onUndo?: () => void;
  canUndo?: boolean;
}) {
  const stream = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState<string | null>(revision.files[0]?.path ?? null);
  const [closed, setClosed] = useState(new Set<string>());
  const [wrap, setWrap] = useState(false);
  const files = revision.files;
  const near = useNearFiles(stream, files);
  const followScroll = useRef(false);
  const toggle = useCallback((path: string) => {
    setSelected(path);
    setClosed((old) => {
      const next = new Set(old);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }, []);
  const [jump, setJump] = useState<{ path: string } | null>(null);
  const [displayed, setDisplayed] = useState(revision.revisionHash);
  if (displayed !== revision.revisionHash) {
    setDisplayed(revision.revisionHash);
    setSelected(files[0]?.path ?? null);
    setClosed(new Set());
    setJump(null);
  }
  useLayoutEffect(() => {
    if (!jump) return;
    const root = stream.current!;
    const section = root.querySelector<HTMLElement>('[data-path="' + CSS.escape(jump.path) + '"]');
    if (section) {
      root.scrollTop = section.offsetTop;
      section
        .querySelector<HTMLButtonElement>('.bench-file-disclosure')
        ?.focus({ preventScroll: true });
    }
    setJump(null);
  }, [jump]);
  const allClosed = closed.size === files.length;
  const locate = (path: string) => {
    followScroll.current = false;
    setSelected(path);
    setClosed((old) => {
      if (!old.has(path)) return old;
      const next = new Set(old);
      next.delete(path);
      return next;
    });
    setJump({ path });
  };
  return (
    <WorkbenchFrame
      leading={leading}
      actions={
        <>
          {onUndo && (
            <WorkbenchMore label={t('更多变更操作')}>
              <button type="button" disabled={!canUndo} onClick={onUndo}>
                {t('撤销此次修改')}
              </button>
            </WorkbenchMore>
          )}
          <WorkbenchButton
            icon={allClosed ? 'unfold' : 'fold'}
            label={allClosed ? t('展开所有文件') : t('折叠所有文件')}
            onClick={() =>
              setClosed(allClosed ? new Set() : new Set(files.map((file) => file.path)))
            }
          />
          <WorkbenchButton
            icon="wrap"
            label={t('自动换行')}
            pressed={wrap}
            onClick={() => setWrap(!wrap)}
          />
        </>
      }
      sidebar={(_visible, returnToContent) => (
        <ChangedFileTree
          change={revision}
          selected={selected}
          onSelect={(file) => {
            returnToContent();
            locate(file.path);
          }}
        />
      )}
    >
      <section
        key={revision.revisionHash}
        className={'bench-diff-stream' + (wrap ? ' is-wrapped' : '')}
        ref={stream}
        aria-label={t('文件差异')}
        tabIndex={0}
        onWheel={() => {
          followScroll.current = true;
        }}
        onPointerDown={() => {
          followScroll.current = true;
        }}
        onKeyDown={(event) => {
          if (
            ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)
          )
            followScroll.current = true;
        }}
        onScroll={(event) => {
          if (followScroll.current) setSelected(fileAtScrollTop(event.currentTarget, files.length));
        }}
      >
        {files.map((file) => (
          <DiffFileSection
            key={file.path}
            file={file}
            revision={revision}
            near={near.has(file.path)}
            expanded={!closed.has(file.path)}
            onToggle={toggle}
            onOpenFile={onOpenFile}
          />
        ))}
        {revision.hiddenFiles > 0 && (
          <p className="bench-note">
            {t('另有')} {revision.hiddenFiles} {t('个文件未列出')}
          </p>
        )}
      </section>
    </WorkbenchFrame>
  );
}

function useNearFiles(stream: RefObject<HTMLElement | null>, files: ChangeSetView['files']) {
  const [near, setNear] = useState(new Set<string>());
  useEffect(() => {
    const root = stream.current!;
    let live = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!live) return;
        setNear((previous) => {
          const next = new Set(previous);
          for (const entry of entries) {
            const path = (entry.target as HTMLElement).dataset.path!;
            if (entry.isIntersecting) next.add(path);
            else next.delete(path);
          }
          return next;
        });
      },
      { root, rootMargin: '240px 0px' },
    );
    for (const section of root.children)
      if (section.hasAttribute('data-path')) observer.observe(section);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [stream, files]);
  return near;
}

function fileAtScrollTop(stream: HTMLElement, count: number): string | null {
  let first = 0,
    end = count;
  while (first + 1 < end) {
    const middle = Math.floor((first + end) / 2);
    if ((stream.children[middle] as HTMLElement).offsetTop <= stream.scrollTop + 1) first = middle;
    else end = middle;
  }
  return (stream.children[first] as HTMLElement | undefined)?.dataset.path ?? null;
}
