import { useState } from 'react';
import type { useBrowserWorkspace } from '../../use-browser-workspace.js';
import { BrowserAnnotation } from './browser-annotation.js';
export function BrowserPageActions({
  id,
  library,
  url,
  taskId,
}: {
  id: string;
  library: ReturnType<typeof useBrowserWorkspace>;
  url: string;
  taskId: string;
}) {
  const { view, act } = library,
    [choice, setChoice] = useState(''),
    [note, setNote] = useState(false),
    [message, setMessage] = useState('');
  const matches = view?.passwords.filter((v) => v.origin === new URL(url).origin) ?? [];
  const options = [
    ...matches.map((p) => ({ kind: 'passwords' as const, id: p.id, label: p.username })),
    ...(view?.contacts ?? []).map((c) => ({ kind: 'contacts' as const, id: c.id, label: c.name })),
  ];
  return (
    <div className="browser-controls">
      {!!options.length && (
        <>
          <select
            aria-label="选择填充资料"
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
          >
            <option value="">选择填充资料</option>
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          <button
            disabled={!choice}
            onClick={async () => {
              const o = options.find((v) => v.id === choice);
              if (!o) return;
              try {
                const r = await window.horae.browserPage({
                  action: 'fill',
                  id,
                  entry: o.id,
                  kind: o.kind,
                });
                setMessage('已填入 ' + r.filled + ' 个字段');
              } catch (e) {
                setMessage(String(e));
              }
            }}
          >
            填入
          </button>
        </>
      )}
      <button onClick={() => setNote(true)}>批注</button>
      {view?.preferences.developer && (
        <button onClick={() => void act({ action: 'page', id, operation: 'devtools' })}>
          DevTools
        </button>
      )}
      {message && <span role="status">{message}</span>}
      {note && view && (
        <BrowserAnnotation
          id={id}
          taskId={taskId}
          url={url}
          preference={view.preferences.annotation}
          close={() => setNote(false)}
        />
      )}
    </div>
  );
}
