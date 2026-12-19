import { t } from '../../i18n.js';
import type { ChangeSetView } from '../../../../../../packages/contracts/src/review.js';
import type { WorkspaceFileTab } from '../../workspace-presentation.js';
import { Icon } from '../../icons.js';
import type { ProjectDirectory } from './project-directory.js';
import { ProjectDirectoryTree } from './project-directory-view.js';
import { WorkbenchFrame } from './workbench-frame.js';

export function ProjectExplorer({
  directory,
  head,
  title,
  onOpenFile,
}: {
  directory: ProjectDirectory;
  head: ChangeSetView | null;
  title: string;
  onOpenFile: (file: WorkspaceFileTab) => void;
}) {
  const { revisionHash, sequence } = directory.workspace;
  return (
    <WorkbenchFrame
      leading={
        <span className="bench-pill">
          <Icon name="folder" size={15} />
          {title}
        </span>
      }
      actions={null}
      sidebarLabel={t('项目文件')}
      compactTreeFirst
      sidebar={(visible) => (
        <ProjectDirectoryTree
          directory={directory}
          selected={null}
          visible={visible}
          onSelect={(path) =>
            onOpenFile({
              path,
              revisionHash,
              sequence,
              parentRevisionHash:
                head?.revisionHash === revisionHash ? head.parentRevisionHash : null,
            })
          }
        />
      )}
    >
      <div className="bench-explorer-empty">
        <Icon name="folder" size={25} />
        <p>{t('选择文件，在标签页中打开')}</p>
      </div>
    </WorkbenchFrame>
  );
}
