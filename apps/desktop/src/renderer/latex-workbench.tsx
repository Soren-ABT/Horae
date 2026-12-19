import { useRef, useState } from 'react';
import { IconButton } from './design/primitives.js';
import { DocumentPreview } from './document-preview.js';
import { t } from './i18n.js';
import { Icon } from './icons.js';
import { useLatexDocument, type LatexDocumentProps } from './latex-document.js';
import { LatexSource } from './latex-source.js';
import { sourceAtPoint, type PdfPosition } from './latex-sync.js';
import type { TexSyncPoint } from '../shared/document-workbench.js';
import { PanelResizeHandle, usePanelResize } from './panel-resize.js';
import './latex-workbench.css';

type Mode = 'code' | 'both' | 'pdf';
type DocumentState = ReturnType<typeof useLatexDocument>;

function Toolbar({
  doc,
  mode,
  change,
}: {
  doc: DocumentState;
  mode: Mode;
  change: (mode: Mode) => void;
}) {
  const { source, dirty, saving, compilation, open, save, exportPdf } = doc;
  return (
    <header className="tex-toolbar">
      <div className="tex-file">
        <Icon name="latex" size={20} />
        <strong title={source.name}>{source.name}</strong>
        {dirty && <span className="tex-dirty" title={t('未保存')} aria-label={t('未保存')} />}
        <IconButton disabled={saving} label={t('打开')} onClick={() => void open()}>
          <Icon name="folder-open" size={18} />
        </IconButton>
        <IconButton
          disabled={saving}
          label={t('保存')}
          title={t('保存') + ' · Ctrl+S'}
          onClick={() => void save()}
        >
          <Icon name="save" size={17} />
        </IconButton>
        {source.session && (
          <IconButton
            disabled={saving}
            label={t('另存为')}
            title={t('另存为') + ' · Ctrl+Shift+S'}
            onClick={() => void save(true)}
          >
            <Icon name="file-plus" size={18} />
          </IconButton>
        )}
      </div>
      <div className="tex-layout" role="group" aria-label={t('编辑器布局')}>
        {(['code', 'both', 'pdf'] as const).map((item) => (
          <button key={item} aria-pressed={mode === item} onClick={() => change(item)}>
            {{ code: t('源码'), both: t('分屏'), pdf: 'PDF' }[item]}
          </button>
        ))}
      </div>
      <div className="tex-actions">
        <button
          className="tex-compile"
          aria-label={t('重新编译')}
          title={t('重新编译') + ' · Ctrl+Enter'}
          disabled={compilation.state === 'running'}
          onClick={compilation.compile}
        >
          <Icon name="refresh" size={16} />
          {t('编译')}
        </button>
        <IconButton
          label={t('导出 PDF')}
          disabled={compilation.state !== 'ready'}
          onClick={() => void exportPdf()}
        >
          <Icon name="download" size={18} />
        </IconButton>
      </div>
    </header>
  );
}

function diagnostic(log: string, name: string) {
  const message = log.match(/^error:\s*(.+)$/im)?.[1] ?? log.trim().split(/\r?\n/)[0] ?? '';
  const error = message.match(/^(.+?\.tex):(\d+):\s*(.*)/i);
  if (!error || error[1]!.split(/[\\/]/).pop() !== name) return { message, line: null };
  return { message: error[3] || message, line: Number(error[2]) };
}

function CompilationStatus({
  doc,
  locate,
}: {
  doc: DocumentState;
  locate: (line: number) => void;
}) {
  const { state, auto, setAuto, log, pdf } = doc.compilation;
  const [expanded, setExpanded] = useState(false);
  const error = state === 'failed' ? diagnostic(log, doc.source.name) : null;
  const status = {
    running: t('编译中…'),
    failed: t('编译失败'),
    ready: t('已编译'),
    pending: t('待编译'),
  };
  return (
    <>
      {error && (
        <div className="tex-diagnostic">
          <Icon name="alert" size={16} />
          {error.line && (
            <button onClick={() => locate(error.line!)}>
              {t('第 {line} 行', { line: error.line })}
            </button>
          )}
          <span title={error.message}>{error.message}</span>
        </div>
      )}
      {expanded && log && <pre className="tex-log">{log}</pre>}
      <footer className="tex-footer">
        <span role="status" data-state={state}>
          {status[state]}{' '}
          {pdf && (error || (!auto && state === 'pending')) && t('· 显示上次成功的 PDF')}
        </span>
        <button role="switch" aria-checked={auto} onClick={() => setAuto(!auto)}>
          <span aria-hidden="true" />
          {t('自动编译')}
        </button>
        <button
          aria-expanded={expanded && !!log}
          disabled={!log}
          onClick={() => setExpanded(!expanded)}
        >
          {t('编译日志')}
          <Icon name="chevron-down" size={14} />
        </button>
      </footer>
    </>
  );
}

export function LatexWorkbench(props: LatexDocumentProps) {
  const doc = useLatexDocument(props);
  return <LatexWorkspaceView key={props.workMode} doc={doc} {...props} />;
}

function LatexWorkspaceView(props: LatexDocumentProps & { doc: DocumentState }) {
  const { doc } = props;
  const research = props.workMode === 'research';
  const { source, compilation, error } = doc;
  const { pdf, state, sync } = compilation;
  const [mode, setMode] = useState<Mode>('both');
  const [target, setTarget] = useState<TexSyncPoint | null>(null);
  const [miss, setMiss] = useState(false);
  const [previousSync, setPreviousSync] = useState(sync);
  if (previousSync !== sync) {
    setPreviousSync(sync);
    setTarget(null);
    setMiss(false);
  }
  const [jump, setJump] = useState<{ line: number; session: string | null } | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const resize = usePanelResize({
    panelRef: pane,
    getContainer: (el) => el.parentElement,
    storageKey: 'horae.latex.source.width.v2.' + props.workMode,
    edge: 'end',
    min: 285,
    max: 1200,
    minRemaining: 315,
    defaultSize: 800,
    defaultFraction: 0.48,
    disabled: mode !== 'both' || !props.active,
  });
  function locateSource(line: number) {
    if (mode === 'pdf') setMode('both');
    setJump({ line, session: source.session });
  }
  function locatePdf(line: number) {
    const point = sync?.find((item) => item.line === line);
    setMiss(!point);
    if (!point) return;
    if (mode === 'code') setMode('both');
    setTarget({ ...point });
  }
  function onPosition(position: PdfPosition) {
    if (!sync) return;
    const line = sourceAtPoint(sync, position);
    setMiss(!line);
    if (line) locateSource(line);
  }
  return (
    <section
      className="latex-workbench"
      data-work-mode={props.workMode}
      aria-label={t('LaTeX 工作台')}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey) return;
        if (e.key.toLowerCase() !== 's' && e.key !== 'Enter') return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Enter') compilation.compile();
        else void doc.save(e.shiftKey);
      }}
    >
      <Toolbar doc={doc} mode={mode} change={setMode} />
      {error && <p role="alert">{error}</p>}
      <div className="latex-pages" data-mode={mode} style={resize.style}>
        <div className="tex-source" hidden={mode === 'pdf'} ref={pane}>
          <LatexSource
            research={research}
            locatePdf={sync ? locatePdf : null}
            text={source.text}
            edit={doc.edit}
            setComposing={compilation.setComposing}
            editor={editor}
            jump={jump?.session === source.session ? jump : null}
          />
          <PanelResizeHandle resize={resize} label={t('调整源码宽度')} />
        </div>
        <div className="tex-preview" hidden={mode === 'code'}>
          {pdf ? (
            <DocumentPreview
              kind="pdf"
              manuscript={research}
              navigation={sync ? { target, onPosition } : null}
              data={pdf}
              name={source.name}
              active={props.active && mode !== 'code'}
            />
          ) : (
            <div className="tex-placeholder">
              <Icon name="document-preview" size={30} />
              {state === 'failed'
                ? t('请展开日志查看错误。')
                : !compilation.auto && state === 'pending'
                  ? t('编译后显示 PDF')
                  : t('正在准备 PDF…')}
            </div>
          )}
        </div>
      </div>
      {miss && (
        <div className="tex-diagnostic" role="status">
          <span>{t('此处没有主文件的定位信息')}</span>
          <IconButton label={t('关闭')} onClick={() => setMiss(false)}>
            <Icon name="close" size={16} />
          </IconButton>
        </div>
      )}
      <CompilationStatus doc={doc} locate={locateSource} />
    </section>
  );
}
