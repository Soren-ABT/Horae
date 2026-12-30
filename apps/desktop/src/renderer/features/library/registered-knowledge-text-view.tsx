import { t } from '../../i18n.js';
import { DocumentReader } from '../../document-reader.js';
import { matchSelection } from './library-match.js';
import type { useRegisteredTextBodyController } from './registered-knowledge-text-controller.js';
export type RegisteredTextBodyViewProps = ReturnType<typeof useRegisteredTextBodyController>;
export function RegisteredTextBodyView({
  source,
  generationHash,
  pageIndex,
  onPdfPage,
  offsets,
  match,
  setOffsets,
  error,
  setRetry,
  current,
  pages,
}: RegisteredTextBodyViewProps) {
  const jumpToStart = !!match && offsets.length === 1 && offsets[0]! > 0;
  return (
    <section
      className="registered-text-reader"
      aria-label={source.mediaType === 'application/pdf' ? t('PDF 提取文本') : t('资料文本分页')}
    >
      {source.mediaType === 'application/pdf' && (
        <p className="pdf-reader-notice">
          {pageIndex === undefined
            ? t('文档提取文本')
            : t('物理第 {page} 页的提取文本', { page: pageIndex + 1 })}{' '}
          {t('· 派生内容，不等同原页图像。')}
        </p>
      )}
      {error ? (
        <div role="alert" className="pdf-reader-error">
          <p>{error}</p>
          <button className="text-button" onClick={() => setRetry((value) => value + 1)}>
            {t('重新读取文本')}
          </button>
        </div>
      ) : !current ? (
        <p role="status">{t('正在读取资料文本…')}</p>
      ) : (
        <>
          <DocumentReader
            identity={JSON.stringify([
              source.artifactHash,
              current.offsetBytes,
              current.contentHash,
            ])}
            path={source.path}
            text={current.content}
            {...matchSelection(current.content, match, current.offsetBytes)}
            format={source.mediaType === 'text/markdown' ? 'markdown' : 'text'}
            complete={current.offsetBytes === 0 && current.bytesRead === current.totalBytes}
            metadata={[
              {
                label:
                  source.mediaType === 'application/pdf'
                    ? t('派生文本 SHA-256')
                    : t('文本原件 SHA-256'),
                value: source.artifactHash,
              },
              { label: t('当前片段 SHA-256'), value: current.contentHash },
              { label: t('资料版本'), value: generationHash },
            ]}
          />
          {pages.length > 0 && (
            <div className="pdf-text-page-links" aria-label={t('文本对应物理页')}>
              {t('来自')}
              {pages.map((index) =>
                onPdfPage ? (
                  <button key={index} className="text-button" onClick={() => onPdfPage(index)}>
                    {t('物理第 {page} 页', { page: index + 1 })}
                  </button>
                ) : (
                  <span key={index}>{t('物理第 {page} 页', { page: index + 1 })}</span>
                ),
              )}
            </div>
          )}
          {current.includesSyntheticSeparator && (
            <p className="pdf-reader-notice">
              {t('片段包含提取时添加的页间分隔符；分隔符不是原文证据。')}
            </p>
          )}
        </>
      )}
      <div className="pdf-text-pagination">
        <button
          className="text-button"
          disabled={(!jumpToStart && offsets.length <= 1) || !current}
          onClick={() => setOffsets((old) => (jumpToStart ? [0] : old.slice(0, -1)))}
        >
          {jumpToStart ? t('从头阅读') : t('上一段文本')}
        </button>
        <span>
          {current
            ? `${current.offsetBytes.toLocaleString()}–${(current.offsetBytes + current.bytesRead).toLocaleString()} / ${current.totalBytes.toLocaleString()} bytes`
            : t('每段最多 16 KiB')}
        </span>
        <button
          className="text-button"
          disabled={!current || current.nextOffsetBytes === null}
          onClick={() => {
            if (current?.nextOffsetBytes != null)
              setOffsets((old) => [...old, current.nextOffsetBytes!]);
          }}
        >
          {t('下一段文本')}
        </button>
      </div>
    </section>
  );
}
