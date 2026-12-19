import { t } from '../../i18n.js';
import { useCallback, useEffect, useState } from 'react';
import type { WorkspaceDiagnosticsPage } from '../../../../../../packages/contracts/src/workspace-diagnostics.js';

const statusCopy = {
  UNSUPPORTED: '此格式暂无诊断提供方。',
  MISSING: '当前版本中没有此文件。',
  TOO_LARGE: '单文件诊断支持 256 KiB 以内的文件。',
};

export function WorkspaceDiagnostics({
  taskId,
  revisionHash,
  path,
  autoCheck = false,
}: {
  taskId: string;
  revisionHash: string;
  path: string;
  autoCheck?: boolean;
}) {
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<WorkspaceDiagnosticsPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const read = useCallback(
    async (next: number) => {
      setBusy(true);
      setError('');
      try {
        const result = await window.horae.getWorkspaceDiagnostics({
          taskId,
          revisionHash,
          path,
          offset: next,
        });
        setPage(result);
        setOffset(next);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : t('无法读取文件诊断。'));
      } finally {
        setBusy(false);
      }
    },
    [taskId, revisionHash, path],
  );
  useEffect(() => {
    if (autoCheck) void read(0);
  }, [autoCheck, read]);
  return (
    <section className="workbench-diagnostics" aria-label={t('文件诊断')}>
      <button
        type="button"
        className="workbench-toggle"
        disabled={busy}
        onClick={() => void read(0)}
      >
        {busy ? t('正在检查…') : autoCheck ? t('重新检查') : t('检查当前文件')}
      </button>
      {error && <p role="alert">{error}</p>}
      {page && page.status !== 'READY' && <p role="status">{t(statusCopy[page.status]!)}</p>}
      {page?.status === 'READY' && (
        <>
          <p role="status">
            {t('TypeScript / JavaScript 单文件诊断')}
            {page.truncated ? ' ' + t('· 已截断') : ''}
          </p>
          {page.items.length ? (
            <ul>
              {page.items.map((item, index) => (
                <li key={offset + index}>
                  <strong>
                    {t('第')} {item.start.line + 1} {t('行，第')} {item.start.character + 1}{' '}
                    {t('列 ·')} {item.code}
                  </strong>
                  <p>{item.message}</p>
                </li>
              ))}
            </ul>
          ) : (
            <p>{t('此文件没有诊断条目。')}</p>
          )}
          {offset > 0 && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void read(Math.max(0, offset - 30))}
            >
              {t('上一页')}
            </button>
          )}
          {page.nextOffset !== null && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void read(page.nextOffset!)}
            >
              {t('下一页')}
            </button>
          )}
        </>
      )}
    </section>
  );
}
