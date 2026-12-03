import { pdfPageStatusLabel } from './pdf-page-status.js';
import { RegisteredKnowledgeText } from './registered-knowledge-text.js';
import type { usePdfReaderBodyController } from './pdf-page-reader-controller.js';
export type PdfReaderBodyViewProps = ReturnType<typeof usePdfReaderBodyController>;
export function PdfReaderBodyView({
  source,
  collectionId,
  generationHash,
  scope,
  pageIndex,
  pageInput,
  setPageInput,
  mode,
  setMode,
  error,
  setRetry,
  imageFailed,
  setImageFailed,
  tabs,
  id,
  current,
  goToPage,
  coverage,
}: PdfReaderBodyViewProps) {
  return (
    <section className="pdf-reader" aria-label="PDF 资料阅读器">
      <PdfReaderBodyPdfReaderToolbar
        {...{
          source,
          pageIndex,
          pageInput,
          setPageInput,
          mode,
          setMode,
          tabs,
          id,
          current,
          goToPage,
        }}
      />
      <p className="pdf-reader-caption">
        物理第 {pageIndex + 1} 页
        {current?.pageLabel !== undefined && ` · 文档页码标签：${current.pageLabel}`}
        {current && ` · ${pdfPageStatusLabel[current.extractionStatus]}`}
        {current?.recognition && ` · OCR（${current.recognition.language}），请对照原页`}
      </p>
      {!coverage.complete && (
        <p className="pdf-reader-notice">
          文本覆盖不完整：{coverage.extractedPages}/{source.origin.pageCount} 页提取到文本。
          {coverage.noTextPages > 0 && ` ${coverage.noTextPages} 页没有可用文字，可查看原页。`}
          {coverage.failedPages + coverage.notAttemptedPages + coverage.limitExceededPages > 0 &&
            ` ${coverage.failedPages + coverage.notAttemptedPages + coverage.limitExceededPages} 页提取失败、未尝试或超限。`}
          原页图像不代表文字已被模型读取。
        </p>
      )}
      <PdfReaderBodyPdfReaderBody
        {...{
          source,
          collectionId,
          generationHash,
          scope,
          pageIndex,
          mode,
          setMode,
          error,
          setRetry,
          imageFailed,
          setImageFailed,
          id,
          current,
          goToPage,
        }}
      />
      <details className="pdf-reader-info">
        <summary>PDF 来源与提取范围</summary>
        <dl>
          <div>
            <dt>PDF 原件 SHA-256</dt>
            <dd>{source.origin.originalHash}</dd>
          </div>
          <div>
            <dt>提取清单 SHA-256</dt>
            <dd>{source.origin.extractionHash}</dd>
          </div>
          <div>
            <dt>派生文本 SHA-256</dt>
            <dd>{source.artifactHash}</dd>
          </div>
          <div>
            <dt>提取器</dt>
            <dd>{source.extractor}</dd>
          </div>
          {current && (
            <>
              <div>
                <dt>原页图像 SHA-256</dt>
                <dd>{current.image.artifactHash}</dd>
              </div>
              <div>
                <dt>渲染配置</dt>
                <dd>{current.renderProfileHash}</dd>
              </div>
              {current.recognition && (
                <div>
                  <dt>OCR 识别器</dt>
                  <dd>
                    {current.recognition.version} · {current.recognition.language}
                  </dd>
                </div>
              )}
            </>
          )}
        </dl>
        <p>
          页码控件使用物理页顺序，文档页码标签供参照。提取文字可能丢失表格、公式和排版信息。OCR
          文字应结合原页核对。
        </p>
      </details>
    </section>
  );
}

type PdfReaderBodyPdfReaderToolbarProps = Pick<
  PdfReaderBodyViewProps,
  | 'source'
  | 'pageIndex'
  | 'pageInput'
  | 'setPageInput'
  | 'mode'
  | 'setMode'
  | 'tabs'
  | 'id'
  | 'current'
  | 'goToPage'
>;
function PdfReaderBodyPdfReaderToolbar({
  source,
  pageIndex,
  pageInput,
  setPageInput,
  mode,
  setMode,
  tabs,
  id,
  goToPage,
}: PdfReaderBodyPdfReaderToolbarProps) {
  return (
    <>
      <div className="pdf-reader-toolbar">
        <div
          className="document-reader-tabs"
          ref={tabs}
          role="tablist"
          aria-label="PDF 阅读方式"
          onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next =
              event.key === 'Home'
                ? 'page'
                : event.key === 'End'
                  ? 'text'
                  : mode === 'page'
                    ? 'text'
                    : 'page';
            setMode(next);
            tabs.current
              ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
              [next === 'page' ? 0 : 1]?.focus();
          }}
        >
          {(['page', 'text'] as const).map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              id={`${id}-${item}`}
              aria-controls={`${id}-body`}
              aria-selected={mode === item}
              tabIndex={mode === item ? 0 : -1}
              onClick={() => setMode(item)}
            >
              {item === 'page' ? '原页' : '提取文本'}
            </button>
          ))}
        </div>
        <div className="pdf-page-controls" role="group" aria-label="PDF 物理页导航">
          <button
            type="button"
            className="text-button"
            aria-label="上一物理页"
            disabled={pageIndex === 0}
            onClick={() => goToPage(pageIndex - 1)}
          >
            ‹
          </button>
          <label>
            <span className="sr-only">PDF 物理页码</span>
            <input
              inputMode="numeric"
              value={pageInput}
              onChange={(event) => setPageInput(event.target.value)}
              onBlur={() => goToPage(Number(pageInput) - 1)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  goToPage(Number(pageInput) - 1);
                }
              }}
            />
          </label>
          <span>/ {source.origin.pageCount}</span>
          <button
            type="button"
            className="text-button"
            aria-label="下一物理页"
            disabled={pageIndex + 1 >= source.origin.pageCount}
            onClick={() => goToPage(pageIndex + 1)}
          >
            ›
          </button>
        </div>
      </div>
    </>
  );
}

type PdfReaderBodyPdfReaderBodyProps = Pick<
  PdfReaderBodyViewProps,
  | 'source'
  | 'collectionId'
  | 'generationHash'
  | 'scope'
  | 'pageIndex'
  | 'mode'
  | 'setMode'
  | 'error'
  | 'setRetry'
  | 'imageFailed'
  | 'setImageFailed'
  | 'id'
  | 'current'
  | 'goToPage'
>;
function PdfReaderBodyPdfReaderBody({
  source,
  collectionId,
  generationHash,
  scope,
  pageIndex,
  mode,
  setMode,
  error,
  setRetry,
  imageFailed,
  setImageFailed,
  id,
  current,
  goToPage,
}: PdfReaderBodyPdfReaderBodyProps) {
  return (
    <>
      <div
        className="pdf-reader-body"
        role="tabpanel"
        id={`${id}-body`}
        aria-labelledby={`${id}-${mode}`}
        tabIndex={0}
      >
        {mode === 'page' ? (
          error || imageFailed ? (
            <div className="pdf-reader-error" role="alert">
              <p>暂时无法显示这一原页。</p>
              <p>{error || '原页图像未能加载。'}</p>
              <button className="text-button" onClick={() => setRetry((value) => value + 1)}>
                重试原页
              </button>
              <button className="text-button" onClick={() => setMode('text')}>
                阅读文档提取文本
              </button>
            </div>
          ) : current ? (
            <figure className="pdf-page-image">
              <img
                src={current.image.dataUrl}
                width={current.image.width}
                height={current.image.height}
                alt={`${source.path} · 物理第 ${pageIndex + 1} 页`}
                draggable={false}
                onError={() => setImageFailed(true)}
              />
              <figcaption>由冻结 PDF 原件生成 · 不代表语义验证</figcaption>
            </figure>
          ) : (
            <p role="status" className="pdf-reader-loading">
              正在读取冻结原页…
            </p>
          )
        ) : current && current.extractionStatus !== 'EXTRACTED' ? (
          <div className="pdf-reader-empty">
            <p>{pdfPageStatusLabel[current.extractionStatus]}</p>
            <p>此页没有可用的提取文本。空结果不表示原页空白，也不表示已完整读取。</p>
          </div>
        ) : current || error ? (
          <RegisteredKnowledgeText
            key={JSON.stringify([pageIndex, current?.textRange ?? null])}
            document={source}
            collectionId={collectionId}
            generationHash={generationHash}
            scope={scope}
            {...(current ? { pageIndex, startBytes: current.textRange.startBytes } : {})}
            onPdfPage={(next) => {
              goToPage(next);
              setMode('page');
            }}
          />
        ) : (
          <p role="status" className="pdf-reader-loading">
            正在读取当前页身份…
          </p>
        )}
      </div>
    </>
  );
}
