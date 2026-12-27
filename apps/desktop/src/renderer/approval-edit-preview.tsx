import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import type { ApprovalEditPreview } from '../../../../packages/contracts/src/approval.js';
import type { WorkspaceEdit } from '../../../../packages/contracts/src/workspace.js';
import { DocumentDiff } from './document-reader.js';

const statusText = {
  conflict: '文件基线或替换内容不匹配。',
  limit: '文件超出预览上限。',
  stale: '这次审批已结束或失效。',
};

export function ApprovalFile({
  taskId,
  approvalId,
  edit,
}: {
  taskId: string;
  approvalId: string;
  edit: WorkspaceEdit;
}) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ApprovalEditPreview | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setError(false);
    setPreview(null);
    void window.horae
      .getApprovalEditPreview({ taskId, approvalId, path: edit.path })
      .then((result) => {
        if (active) setPreview(result);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [open, taskId, approvalId, edit.path]);
  return (
    <details className="approval-file" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {
          {
            create: t('新增'),
            copy: t('复制'),
            write: t('写入'),
            append: t('追加'),
            replace: t('替换'),
            patch: t('修改'),
            delete: t('删除'),
          }[edit.op]
        }{' '}
        {edit.op === 'copy' && (
          <>
            <code>{edit.sourcePath}</code>
            {' → '}
          </>
        )}
        <code>{edit.path}</code>
      </summary>
      {open &&
        (preview?.status === 'ready' ? (
          <DocumentDiff before={preview.before} after={preview.after} comparison="proposal" />
        ) : (
          <small role="status">
            {error
              ? t('读取差异失败。')
              : preview
                ? t(statusText[preview.status])
                : t('正在读取差异…')}
          </small>
        ))}
    </details>
  );
}
