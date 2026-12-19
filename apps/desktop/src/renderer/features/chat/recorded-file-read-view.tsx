import { t } from '../../i18n.js';
import { useEffect, useId, useState, memo } from 'react';
import type { ActivityEntry } from '../../../../../../packages/contracts/src/activity.js';
import { readRecordedFile } from './recorded-file-read.js';
import { highlightCode } from './code-highlight.js';
import { CopyText, WrapText } from './tool-detail-controls.js';

type ReadContent = NonNullable<Awaited<ReturnType<typeof readRecordedFile>>>;

const FileLines = memo(function FileLines({
  text,
  path,
  fromStart,
}: {
  text: string;
  path: string;
  fromStart: boolean;
}) {
  const language = /\.([\w-]+)$/.exec(path)?.[1] ?? '';
  // A byte offset cannot tell us an absolute line number. Avoid splitting
  // large generated files into tens of thousands of DOM elements.
  if (fromStart && text.length <= 32 * 1024 && text.includes('\n')) {
    const lines = text.split(/(?<=\n)/);
    if (lines.length > 1 && lines.length <= 512)
      return lines.map((line, i) => (
        <span key={i} className="file-snapshot-line" data-line={i + 1}>
          {highlightCode(line, language)}
        </span>
      ));
  }
  return highlightCode(text, language);
});

export function FileSnapshot({ value, path }: { value: ReadContent; path: string }) {
  const [wrapped, setWrapped] = useState(true);
  const id = useId();
  const partial = value.offsetBytes > 0 || value.truncated;
  const size = t('{count} 字节', { count: value.bytesRead });
  return (
    <div
      className="activity-read-content file-snapshot"
      data-prose={/\.(txt|md|mdx|markdown|rst)$/i.test(path) || undefined}
    >
      <header>
        <small
          title={
            value.offsetBytes
              ? t('字节偏移 {offset}', { offset: value.offsetBytes })
              : t('文件开头')
          }
        >
          {t('当时读取的内容')}
          <span> · {size}</span>
          {partial && <span className="command-caution"> · {t('部分文件')}</span>}
        </small>
        {value.text && (
          <>
            <WrapText
              wrapped={wrapped}
              setWrapped={setWrapped}
              target={id}
              label={t('文件自动换行')}
            />
            <CopyText text={value.text} label={partial ? t('复制读取片段') : t('复制文件内容')} />
          </>
        )}
      </header>
      <pre
        id={id}
        data-wrap={wrapped || undefined}
        tabIndex={0}
        role="region"
        aria-label={t('查看当时读取的内容 · {target}', { target: path })}
      >
        {value.text ? (
          <FileLines text={value.text} path={path} fromStart={value.offsetBytes === 0} />
        ) : (
          t('（空内容）')
        )}
      </pre>
    </div>
  );
}

export function RecordedReadContent({ entry, hash }: { entry: ActivityEntry; hash: string }) {
  const [value, setValue] = useState<ReadContent>();
  const [error, setError] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setError(false);
    setValue(undefined);
    void readRecordedFile(window.horae, entry, hash, abort.signal)
      .then((result) => {
        if (abort.signal.aborted) return;
        if (result) setValue(result);
        else setError(true);
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true);
      });
    return () => abort.abort();
  }, [entry.id, entry.taskId, entry.turnId, entry.target, entry.tool, hash, attempt]);
  if (!value)
    return (
      <small className="activity-read-content" role="status">
        {error ? t('这次读取的内容已不可用。') : t('正在打开读取记录…')}
        {error && (
          <button type="button" className="text-button" onClick={() => retry((n) => n + 1)}>
            {t('重新读取')}
          </button>
        )}
      </small>
    );
  return <FileSnapshot value={value} path={entry.target ?? ''} />;
}
