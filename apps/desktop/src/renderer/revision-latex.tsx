import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import { LatexWorkbench } from './latex-workbench.js';
import type { WorkspaceFileTab } from './workspace-presentation.js';
import { MAX_TEX_BYTES } from '../shared/document-workbench.js';
import type { Mode } from '../shared/types.js';
export function RevisionLatex({
  workMode,
  file,
  taskId,
  hidden,
}: {
  file: WorkspaceFileTab;
  workMode: Mode;
  taskId: string;
  hidden: boolean;
}) {
  const [text, setText] = useState<string | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    if (hidden || text !== null || error) return;
    let live = true;
    async function load() {
      const parts: string[] = [];
      let offset: number | null = 0;
      while (offset !== null && live) {
        const result = await window.horae.getRevisionFile({
          taskId,
          path: file.path,
          revisionHash: file.revisionHash,
          offsetBytes: offset,
        });
        if (result.missing) throw new Error(t('这个修订中的源文件已移除。'));
        if (result.fileBytes > MAX_TEX_BYTES) throw new Error(t('源文件超过 2 MiB。'));
        parts.push(result.text);
        offset = result.nextOffsetBytes;
      }
      if (live) setText(parts.join(''));
    }
    void load().catch((e) => {
      if (live) setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      live = false;
    };
  }, [file, taskId, hidden, text, error]);
  return (
    <div style={{ height: '100%' }} hidden={hidden}>
      {text !== null ? (
        <LatexWorkbench
          workMode={workMode}
          active={!hidden}
          identity={[taskId, file.revisionHash, file.path].join('/')}
          initial={{ name: file.path.split('/').at(-1)!, text }}
          revision={{ taskId, path: file.path, revisionHash: file.revisionHash }}
        />
      ) : error ? (
        <p role="alert">
          {error} <button onClick={() => setError('')}>{t('重试')}</button>
        </p>
      ) : (
        <p role="status">{t('正在打开 LaTeX…')}</p>
      )}
    </div>
  );
}
