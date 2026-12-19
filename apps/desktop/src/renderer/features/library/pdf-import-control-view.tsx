import { t } from '../../i18n.js';
import { finishedImport, importStateLabel } from './pdf-import-protocol.js';
import type { usePdfImportControlController } from './pdf-import-control-controller.js';
export type PdfImportControlViewProps = ReturnType<typeof usePdfImportControlController>;
export function PdfImportControlView({
  disabled,
  onSelectCollection,
  pendingId,
  job,
  historyOffset,
  setHistoryOffset,
  setHistoryRetry,
  error,
  busy,
  expanded,
  setExpanded,
  history,
  historyError,
  historyLoading,
  startImport,
  controlImport,
  jobs,
}: PdfImportControlViewProps) {
  return (
    <div className="pdf-import-control">
      <div className="pdf-import-actions">
        <button
          className="text-button"
          disabled={disabled || busy || Boolean(pendingId && job && !finishedImport(job))}
          onClick={() => void startImport()}
        >
          {busy ? t('正在处理 PDF 导入…') : pendingId ? t('以原身份重试 PDF 导入') : t('导入 PDF')}
        </button>
        <button
          className="text-button"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((value) => !value);
            setHistoryRetry((value) => value + 1);
          }}
        >
          {t('PDF 导入记录')}
        </button>
        <span>{t('本机保存与提取，不调用模型')}</span>
      </div>
      {expanded && (
        <section className="pdf-import-jobs" aria-label={t('PDF 导入记录')}>
          {pendingId && (
            <p className="pdf-import-job-id">
              {t('请求 {id} · 未确认结果时保留原身份。', { id: pendingId })}
              <button
                className="text-button"
                disabled={busy}
                onClick={() => setHistoryRetry((value) => value + 1)}
              >
                {t('核对导入状态')}
              </button>
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {historyError && (
            <p role="alert">
              {historyError}{' '}
              <button className="text-button" onClick={() => setHistoryRetry((value) => value + 1)}>
                {t('刷新导入记录')}
              </button>
            </p>
          )}
          {historyLoading && <p role="status">{t('正在读取导入记录…')}</p>}
          {!historyLoading && !historyError && jobs.length === 0 && (
            <p>
              {pendingId
                ? t('尚未查到持久导入记录；可使用原身份明确重试，不会自动重新选择文件。')
                : t('还没有 PDF 导入记录。')}
            </p>
          )}
          <PdfImportControlPdfImportJob
            {...{ disabled, onSelectCollection, pendingId, busy, controlImport, jobs }}
          />
          {history && (
            <div className="pdf-import-actions">
              <button
                className="text-button"
                disabled={historyLoading || historyOffset === 0}
                onClick={() => setHistoryOffset(Math.max(0, historyOffset - 5))}
              >
                {t('上一批导入')}
              </button>
              <span>{t('{count} 次导入', { count: history.total })}</span>
              <button
                className="text-button"
                disabled={historyLoading || history.nextOffset === null}
                onClick={() => setHistoryOffset(history.nextOffset!)}
              >
                {t('下一批导入')}
              </button>
            </div>
          )}
          <p>
            {t(
              '关闭界面不会取消导入。恢复会复用已保存原件，并继续导入其余文件；完成后需在任务中明确绑定。',
            )}
          </p>
        </section>
      )}
    </div>
  );
}

type PdfImportControlPdfImportJobProps = Pick<
  PdfImportControlViewProps,
  'disabled' | 'onSelectCollection' | 'pendingId' | 'busy' | 'controlImport' | 'jobs'
>;
function PdfImportControlPdfImportJob({
  disabled,
  onSelectCollection,
  pendingId,
  busy,
  controlImport,
  jobs,
}: PdfImportControlPdfImportJobProps) {
  return (
    <>
      {jobs.map((item) => (
        <article key={item.requestId} className="pdf-import-job">
          <header>
            <strong>{item.label}</strong>
            <span>{t(importStateLabel[item.state])}</span>
          </header>
          {item.collection && (
            <p>
              {t('{count} 篇资料', { count: item.collection.documentCount })} ·{' '}
              {item.collection.partial
                ? t('文本覆盖不完整，请查看逐页状态')
                : t('已完成提取规则范围内导入')}
            </p>
          )}
          {item.diagnostics.map((line, index) => (
            <p key={index}>{line}</p>
          ))}
          <div className="pdf-import-actions">
            {item.allowedActions.cancel && (
              <button
                className="text-button"
                disabled={busy || disabled || Boolean(pendingId && pendingId !== item.requestId)}
                onClick={() => void controlImport(item, 'cancel')}
              >
                {t('取消此 PDF 导入')}
              </button>
            )}
            {item.allowedActions.resume && (
              <button
                className="text-button"
                disabled={busy || disabled || Boolean(pendingId && pendingId !== item.requestId)}
                onClick={() => void controlImport(item, 'resume')}
              >
                {t('恢复此 PDF 导入')}
              </button>
            )}
            {item.state === 'READY' && item.collection && onSelectCollection && (
              <button
                className="text-button"
                disabled={busy || disabled}
                onClick={() => onSelectCollection(item.collection!)}
              >
                {t('选择此 PDF 资料库')}
              </button>
            )}
          </div>
          <details>
            <summary>{t('文件与导入身份')}</summary>
            <p className="pdf-import-job-id">
              {item.requestId} ·{' '}
              {t('修订 {revision} · 尝试 {attempts}', {
                revision: item.revision,
                attempts: item.attempts,
              })}
            </p>
            <ul>
              {item.sources.map((source) => (
                <li key={source.index}>
                  {source.fileName} · {source.state}
                  {source.diagnostics.map((line, index) => (
                    <p key={index}>{line}</p>
                  ))}
                </li>
              ))}
            </ul>
          </details>
        </article>
      ))}
    </>
  );
}
