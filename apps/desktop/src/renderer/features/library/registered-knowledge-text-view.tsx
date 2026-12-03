import { DocumentReader } from '../../document-reader.js';
import type { useRegisteredTextBodyController } from './registered-knowledge-text-controller.js';
export type RegisteredTextBodyViewProps = ReturnType<typeof useRegisteredTextBodyController>;
export function RegisteredTextBodyView({
  source,
  generationHash,
  pageIndex,
  onPdfPage,
  offsets,
  setOffsets,
  error,
  setRetry,
  current,
  pages,
}: RegisteredTextBodyViewProps) {
  return (
    <section
      className="registered-text-reader"
      aria-label={source.mediaType === 'application/pdf' ? 'PDF 提取文本' : '资料文本分页'}
    >
      {source.mediaType === 'application/pdf' && (
        <p className="pdf-reader-notice">
          {pageIndex === undefined ? '文档提取文本' : `物理第 ${pageIndex + 1} 页的提取文本`} ·
          派生内容，不等同原页图像。
        </p>
      )}
      {error ? (
        <div role="alert" className="pdf-reader-error">
          <p>{error}</p>
          <button className="text-button" onClick={() => setRetry((value) => value + 1)}>
            重新读取文本
          </button>
        </div>
      ) : !current ? (
        <p role="status">正在读取资料文本…</p>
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
            format={source.mediaType === 'text/markdown' ? 'markdown' : 'text'}
            complete={current.offsetBytes === 0 && current.bytesRead === current.totalBytes}
            metadata={[
              {
                label:
                  source.mediaType === 'application/pdf' ? '派生文本 SHA-256' : '文本原件 SHA-256',
                value: source.artifactHash,
              },
              { label: '当前片段 SHA-256', value: current.contentHash },
              { label: '资料版本', value: generationHash },
            ]}
          />
          {pages.length > 0 && (
            <div className="pdf-text-page-links" aria-label="文本对应物理页">
              来自
              {pages.map((index) =>
                onPdfPage ? (
                  <button key={index} className="text-button" onClick={() => onPdfPage(index)}>
                    物理第 {index + 1} 页
                  </button>
                ) : (
                  <span key={index}>物理第 {index + 1} 页</span>
                ),
              )}
            </div>
          )}
          {current.includesSyntheticSeparator && (
            <p className="pdf-reader-notice">
              片段包含提取时添加的页间分隔符；分隔符不是原文证据。
            </p>
          )}
        </>
      )}
      <div className="pdf-text-pagination">
        <button
          className="text-button"
          disabled={offsets.length <= 1 || !current}
          onClick={() => setOffsets((old) => old.slice(0, -1))}
        >
          上一段文本
        </button>
        <span>
          {current
            ? `${current.offsetBytes.toLocaleString()}–${(current.offsetBytes + current.bytesRead).toLocaleString()} / ${current.totalBytes.toLocaleString()} bytes`
            : '每段最多 16 KiB'}
        </span>
        <button
          className="text-button"
          disabled={!current || current.nextOffsetBytes === null}
          onClick={() => {
            if (current?.nextOffsetBytes != null)
              setOffsets((old) => [...old, current.nextOffsetBytes!]);
          }}
        >
          下一段文本
        </button>
      </div>
    </section>
  );
}
