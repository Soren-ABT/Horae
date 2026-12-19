import { t } from '../../i18n.js';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  supportsBrowserAnnotation,
  type BrowserPageReply,
} from '../../../../../../packages/contracts/src/browser-workspace.js';
type Rect = { x: number; y: number; width: number; height: number };
function useAnnotationCapture(
  id: string,
  taskId: string,
  include: boolean,
  setError: (s: string) => void,
) {
  const [vision, setVision] = useState(false),
    [shot, setShot] = useState<BrowserPageReply | null>(null);
  useEffect(() => {
    let alive = true;
    void Promise.all([
      window.horae.getUserTask({ taskId }),
      window.horae.getTaskModelResources({ taskId }),
    ])
      .then(([task, resources]) => {
        if (!alive) return;
        setVision(supportsBrowserAnnotation(resources, task?.view.task.modelBinding));
      })
      .catch((e) => {
        if (alive) setError(String(e));
      });
    return () => {
      alive = false;
    };
  }, [taskId, setError]);
  useEffect(() => {
    if (!vision || !include) return;
    let alive = true;
    let token: string | undefined;
    void window.horae
      .browserPage({ action: 'capture', id, taskId })
      .then((r) => {
        token = r.token;
        if (alive) setShot(r);
        else if (token)
          void window.horae.browserPage({ action: 'discardCapture', token }).catch(() => {});
      })
      .catch((e) => {
        if (alive) setError(String(e));
      });
    return () => {
      alive = false;
      setShot(null);
      if (token) void window.horae.browserPage({ action: 'discardCapture', token }).catch(() => {});
    };
  }, [vision, include, id, taskId, setError]);
  return { vision, shot };
}

export function BrowserAnnotation({
  id,
  url,
  taskId,
  preference,
  close,
}: {
  id: string;
  url: string;
  taskId: string;
  preference: 'ask' | 'include' | 'text';
  close: () => void;
}) {
  const [rect, setRect] = useState<Rect>({ x: 0, y: 0, width: 1, height: 1 });
  const [text, setText] = useState(''),
    [include, setInclude] = useState(preference === 'include'),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const { shot, vision } = useAnnotationCapture(
    id,
    taskId,
    include && preference !== 'text',
    setError,
  );
  const start = useRef<{ x: number; y: number } | null>(null),
    img = useRef<HTMLImageElement>(null),
    dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  function point(e: React.PointerEvent) {
    const b = img.current!.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)),
      y: Math.max(0, Math.min(1, (e.clientY - b.top) / b.height)),
    };
  }
  const attach = vision && include && preference !== 'text';
  return createPortal(
    <dialog
      className="browser-annotation"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <h2>{t('网页批注')}</h2>
      <p>{url}</p>
      {shot?.image && (
        <div
          className="browser-crop"
          onPointerDown={(e) => {
            start.current = point(e);
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (!start.current) return;
            const end = point(e),
              a = start.current;
            setRect({
              x: Math.min(a.x, end.x),
              y: Math.min(a.y, end.y),
              width: Math.abs(a.x - end.x),
              height: Math.abs(a.y - end.y),
            });
          }}
          onPointerUp={() => {
            start.current = null;
          }}
        >
          <img ref={img} src={shot.image} draggable={false} alt={t('待批注网页，拖动选择区域')} />
          <i
            style={{
              left: rect.x * 100 + '%',
              top: rect.y * 100 + '%',
              width: rect.width * 100 + '%',
              height: rect.height * 100 + '%',
            }}
          />
        </div>
      )}
      <label>
        {t('批注内容')}
        <textarea
          aria-label={t('批注内容')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={4000}
        />
      </label>
      {vision && preference !== 'text' ? (
        <label>
          <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
          {t('随消息附上选区')}
        </label>
      ) : (
        <p>{t('当前批注仅发送文字。')}</p>
      )}
      <p role="alert">{error}</p>
      <div className="browser-controls">
        <button
          disabled={
            busy ||
            !text.trim() ||
            (attach && (!shot?.token || rect.width <= 0 || rect.height <= 0))
          }
          onClick={async () => {
            setBusy(true);
            try {
              if (attach)
                await window.horae.browserPage({
                  action: 'annotate',
                  token: shot!.token!,
                  taskId,
                  rect,
                });
              window.dispatchEvent(
                new CustomEvent('horae-browser-note', {
                  detail: { taskId, text: text.trim() + '\n' + url },
                }),
              );
              close();
            } catch (e) {
              setError(String(e));
              setBusy(false);
            }
          }}
        >
          {t('加入消息草稿')}
        </button>
        <button disabled={busy} onClick={close}>
          {t('取消')}
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
