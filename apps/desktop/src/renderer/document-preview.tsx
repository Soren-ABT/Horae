import { t } from './i18n.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PreviewFile } from '../shared/document-workbench.js';
import { fileIcon } from './file-icon.js';
import { Icon } from './icons.js';
import type { TexNavigation } from './latex-sync.js';
import './document-workbench.css';
function isDark() {
  return (
    getComputedStyle(document.documentElement).colorScheme === 'dark' ||
    document.documentElement.dataset.theme === 'dark'
  );
}
export function DocumentPreview({
  kind,
  data,
  name,
  manuscript = false,
  navigation,
  active = true,
}: Pick<PreviewFile, 'kind' | 'data' | 'name'> & {
  manuscript?: boolean;
  navigation?: TexNavigation | null;
  active?: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(0);
  const serial = useRef(0);
  const sent = useRef<(Pick<PreviewFile, 'kind' | 'data'> & { serial: number }) | null>(null);
  const send = useCallback(() => {
    if (!active || !frame.current?.contentWindow || !loaded) return;
    if (sent.current?.data === data && sent.current.kind === kind) return;
    // Transfer just the document bytes, retaining the source for a resumed viewer.
    const bytes = data.slice().buffer;
    frame.current.contentWindow.postMessage(
      { type: 'document', kind, bytes, dark: isDark(), manuscript, serial: ++serial.current },
      'app://preview',
      [bytes],
    );
    sent.current = { kind, data, serial: serial.current };
  }, [active, kind, data, manuscript, loaded]);
  useEffect(send, [send]);
  const enabled = !!navigation;
  const target = navigation?.target;
  useEffect(() => {
    if (!manuscript || !loaded || !sent.current) return;
    frame.current?.contentWindow?.postMessage(
      { type: 'tex-sync', serial: sent.current.serial, enabled: active && enabled },
      'app://preview',
    );
  }, [active, manuscript, loaded, data, enabled]);
  useEffect(() => {
    if (!active || !manuscript || !loaded || !target || !sent.current) return;
    frame.current?.contentWindow?.postMessage(
      { type: 'tex-target', serial: sent.current.serial, point: target },
      'app://preview',
    );
  }, [loaded, target]);
  useEffect(() => {
    if (!active || !manuscript || !navigation) return;
    function receive(event: MessageEvent) {
      if (event.origin !== 'app://preview' || event.source !== frame.current?.contentWindow) return;
      const msg = event.data;
      if (
        msg?.type !== 'tex-source' ||
        !sent.current ||
        msg.serial !== sent.current.serial ||
        sent.current.data !== data ||
        !Number.isSafeInteger(msg.page) ||
        !Number.isFinite(msg.x) ||
        !Number.isFinite(msg.y)
      )
        return;
      navigation?.onPosition(msg);
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [active, manuscript, navigation, data]);
  useEffect(() => {
    if (active || kind !== 'pdf') return;
    const timer = setTimeout(() => {
      sent.current = null;
      frame.current?.contentWindow?.postMessage({ type: 'suspend' }, 'app://preview');
    }, 10000);
    return () => clearTimeout(timer);
  }, [active, kind]);
  useEffect(() => {
    const observer = new MutationObserver(() =>
      frame.current?.contentWindow?.postMessage(
        { type: 'appearance', dark: isDark() },
        'app://preview',
      ),
    );
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });
    return () => observer.disconnect();
  }, []);
  return (
    <iframe
      ref={frame}
      className="original-document-frame"
      title={t('{name} · 文档预览', { name })}
      sandbox="allow-scripts allow-same-origin"
      src="app://preview/index.html"
      onLoad={() => {
        sent.current = null;
        setLoaded((version) => version + 1);
      }}
    />
  );
}
export function DocumentWorkbench({ active = true }: { active?: boolean }) {
  const [file, setFile] = useState<PreviewFile | null>(null),
    [error, setError] = useState('');
  const choose = async () => {
    try {
      const next = await window.horae.documentWorkbench({ action: 'open', family: 'documents' });
      if (next?.type === 'file' && next.kind !== 'tex') {
        setFile(next);
        setError('');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <section className="original-document-workbench" aria-label={t('文档预览')}>
      {file ? (
        <>
          <header className="document-workbar">
            <Icon name={fileIcon(file.name)} size={15} />
            <strong title={file.name}>{file.name}</strong>
            <button onClick={() => void choose()}>{t('打开其他文档')}</button>
          </header>
          <DocumentPreview
            key={file.session}
            name={file.name}
            kind={file.kind}
            data={file.data}
            active={active}
          />
        </>
      ) : (
        <div className="document-empty">
          <Icon name="document-preview" size={28} />
          <h3>{t('文档预览')}</h3>
          <p>PDF、Word、PowerPoint、Excel</p>
          <button onClick={() => void choose()}>{t('打开本地文档')}</button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
