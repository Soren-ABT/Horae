import { locale, t } from './i18n.js';
import { useId, useState } from 'react';
import { Icon } from './icons.js';
import { FileGlyph } from './features/workbench/file-glyph.js';
import { describeWorkspaceTabs, type WorkspaceFileTab } from './workspace-presentation.js';
import type { RecentWorkspaceFile } from './workspace-recent-files.js';

export function RecentFiles({
  files,
  onOpen,
}: {
  files: RecentWorkspaceFile[];
  onOpen: (file: WorkspaceFileTab) => void;
}) {
  const dateLabel = new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric' });
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  if (!files.length) return null;
  const tabs = describeWorkspaceTabs(files.map((item) => item.file));
  const visible = expanded ? files : files.slice(0, 6);
  return (
    <section className="side-recent" aria-label={t('最近文件')}>
      <header>
        <h2>{t('最近')}</h2>
        {files.length > 6 && (
          <button
            className="side-browser-icon"
            type="button"
            aria-label={expanded ? t('收起最近文件') : t('展开最近文件')}
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded(!expanded)}
          >
            <Icon name={expanded ? 'fold' : 'unfold'} size={15} />
          </button>
        )}
      </header>
      <div className="side-recent-grid" id={id}>
        {visible.map(({ file, openedAt }, index) => {
          const tab = tabs[index]!;
          const opened = new Date(openedAt);
          return (
            <button type="button" key={tab.id} onClick={() => onOpen(file)} title={tab.tooltip}>
              <FileGlyph path={file.path} size={20} />
              <span>
                <strong>{tab.title}</strong>
                <small>
                  {file.path.includes('/')
                    ? file.path.slice(0, file.path.lastIndexOf('/'))
                    : t('文件')}
                </small>
              </span>
              <time dateTime={opened.toISOString()} title={opened.toLocaleString(locale())}>
                {dateLabel.format(opened)}
              </time>
            </button>
          );
        })}
      </div>
    </section>
  );
}
