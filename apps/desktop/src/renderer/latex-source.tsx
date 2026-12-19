import { memo, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Icon } from './icons.js';
import { IconButton } from './design/primitives.js';
import { t } from './i18n.js';
import { highlightCode } from './features/chat/code-highlight.js';

const TexLine = memo(function TexLine({ line }: { line: string }) {
  return <div>{line ? highlightCode(line, 'latex') : '\u200b'}</div>;
});

function outline(text: string) {
  const items = [];
  const pattern =
    /^[ \t]*\\(title|chapter|(?:sub){0,2}section)\*?(?:\[[^\]\n]*\])?\{([^\n{}]+)\}/gm;
  for (const match of text.matchAll(pattern)) {
    items.push({ offset: match.index, name: match[2]!, level: match[1]!.startsWith('sub') });
    if (items.length >= 300) break;
  }
  return items;
}

function linePosition(text: string, line: number) {
  let offset = 0;
  for (let number = 1; number < line; number++) {
    const end = text.indexOf('\n', offset);
    if (end === -1) return text.length;
    offset = end + 1;
  }
  return offset;
}

function reveal(editor: HTMLTextAreaElement, mirror: HTMLDivElement | null, offset: number) {
  const nextLine = editor.value.indexOf('\n', offset);
  editor.setSelectionRange(offset, nextLine < 0 ? editor.value.length : nextLine);
  editor.focus({ preventScroll: true });
  const line = mirror?.children.item(editor.value.slice(0, offset).split('\n').length - 1);
  if (line instanceof HTMLElement && line.offsetHeight) {
    editor.scrollTop = Math.max(0, line.offsetTop - editor.clientHeight / 3);
    mirror!.scrollTop = editor.scrollTop;
  } else {
    // For large plain-text sources let Chromium reveal the native selection.
    editor.blur();
    editor.focus();
  }
}

export function LatexSource({
  research,
  locatePdf,
  text,
  edit,
  setComposing,
  editor,
  jump,
}: {
  research: boolean;
  locatePdf: ((line: number) => void) | null;
  text: string;
  edit: (value: string) => void;
  setComposing: (value: boolean) => void;
  editor: RefObject<HTMLTextAreaElement | null>;
  jump: { line: number } | null;
}) {
  const mirror = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState(0);
  const source = useMemo(() => text.replace(/\r\n?/g, '\n'), [text]);
  const sections = useMemo(() => (research ? outline(source) : []), [research, source]);
  const current = sections.findLast((item) => item.offset <= caret);
  const lines = useMemo(() => {
    if (source.length > 96 * 1024) return null;
    const parts = source.split('\n', 2001);
    // Keep the native editor usable for very long generated sources.
    return parts.length > 2000 ? null : parts;
  }, [source]);
  const formatted = useMemo(
    () => lines?.map((line, index) => <TexLine line={line} key={index} />),
    [lines],
  );
  const location = useMemo(() => {
    if (!lines) return null;
    let line = 1;
    let start = 0;
    while (line < lines.length && start + lines[line - 1]!.length < caret) {
      start += lines[line - 1]!.length + 1;
      line++;
    }
    return { line, label: t('行 {line}，列 {column}', { line, column: caret - start + 1 }) };
  }, [lines, caret]);

  useLayoutEffect(() => {
    if (!research || !location) return;
    const line = mirror.current?.children.item(location.line - 1);
    line?.classList.add('tex-current-line');
    return () => line?.classList.remove('tex-current-line');
  }, [research, location?.line, lines]);

  useLayoutEffect(() => {
    const node = editor.current;
    const paint = mirror.current;
    if (!node || !paint) return;
    const sync = () => {
      paint.style.width = node.clientWidth + 'px';
      paint.scrollTop = node.scrollTop;
    };
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    sync();
    return () => observer.disconnect();
  }, [editor, !!lines]);

  useLayoutEffect(() => {
    if (!jump || !editor.current) return;
    const offset = linePosition(editor.current.value, jump.line);
    reveal(editor.current, mirror.current, offset);
    setCaret(offset);
  }, [jump, editor]);

  return (
    <>
      <div className="tex-source-bar">
        {sections.length ? (
          <label className="tex-outline" title={t('跳转到章节')}>
            <Icon name="file-tree" size={16} />
            <span>{current?.name ?? t('文档大纲')}</span>
            <Icon name="chevron-down" size={13} />
            <select
              value=""
              aria-label={t('文档大纲')}
              onChange={(event) => {
                if (!editor.current || event.target.value === '') return;
                const offset = Number(event.target.value);
                reveal(editor.current, mirror.current, offset);
                setCaret(offset);
              }}
            >
              <option disabled value="">
                {t('跳转到章节')}
              </option>
              {sections.map((item) => (
                <option value={item.offset} key={item.offset}>
                  {item.level ? '　' : ''}
                  {item.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span>{t('源码')}</span>
        )}
        {location && <span className="tex-location">{location.label}</span>}
        {locatePdf && (
          <IconButton
            label={t('定位到 PDF')}
            title={t('定位到 PDF，按住 Ctrl 单击 PDF 可返回源码')}
            onClick={() => {
              const node = editor.current;
              if (node) locatePdf(node.value.slice(0, node.selectionStart).split('\n').length);
            }}
          >
            <Icon name="file-search" size={16} />
          </IconButton>
        )}
      </div>
      <div className="tex-editor" data-highlight={!!lines || undefined}>
        {lines && (
          <div className="tex-mirror" aria-hidden="true" ref={mirror}>
            {formatted}
          </div>
        )}
        <textarea
          ref={editor}
          aria-label={t('LaTeX 源代码')}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          value={source}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onScroll={(event) => {
            if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onChange={(event) => {
            setCaret(event.target.selectionStart);
            edit(event.target.value);
          }}
        />
      </div>
    </>
  );
}
