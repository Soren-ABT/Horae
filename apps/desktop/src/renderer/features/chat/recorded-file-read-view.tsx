import { useEffect, useState } from 'react';
import type { ActivityEntry } from '../../../../../../packages/contracts/src/activity.js';
import { readRecordedFile } from './recorded-file-read.js';

export function RecordedReadContent({ entry, hash }: { entry: ActivityEntry; hash: string }) {
  const [value, setValue] = useState<Awaited<ReturnType<typeof readRecordedFile>>>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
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
  }, [entry.id, entry.taskId, entry.turnId, entry.target, entry.tool, hash]);
  if (!value)
    return (
      <small className="activity-read-content" role="status">
        {error ? '这次读取的内容已不可用。' : '正在打开读取记录…'}
      </small>
    );
  return (
    <div className="activity-read-content">
      <small>
        当时读取的内容 · {value.offsetBytes ? `字节偏移 ${value.offsetBytes}` : '文件开头'} ·{' '}
        {value.bytesRead} 字节
        {value.truncated ? ' · 部分文件' : ''}
      </small>
      <pre>{value.text || '（空内容）'}</pre>
    </div>
  );
}
