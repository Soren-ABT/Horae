import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from '../../design/primitives.js';
import { Icon } from '../../icons.js';
import { toast } from '../../ui/toast.js';
import './chat-table-actions.css';

function copyTable(table: HTMLTableElement) {
  const rows = Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell) => {
      const text = cell.innerText;
      return /["\t\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
    }).join('\t'),
  );
  void window.horae
    .copyText({ text: rows.join('\r\n') })
    .then(() => toast({ title: '已复制表格', tone: 'success' }))
    .catch((error) => toast({ title: '复制失败', description: String(error), tone: 'error' }));
}

export function ChatTable({ children }: { children?: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const table = useRef<HTMLTableElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  // Keep the header readable even when the last visible column is scrolled or right-aligned.
  function placeActions() {
    const header = table.current?.tHead;
    const toolbar = actions.current;
    if (!header || !toolbar || !toolbar.parentElement?.matches(':hover, :focus-within')) return;
    const bounds = toolbar.getBoundingClientRect();
    const range = document.createRange();
    const crowded = Array.from(header.rows[0]?.cells ?? []).some((cell) => {
      range.selectNodeContents(cell);
      return Array.from(range.getClientRects()).some(
        (rect) => rect.right > bounds.left - 4 && rect.left < bounds.right + 4,
      );
    });
    toolbar.toggleAttribute('data-above', crowded);
  }

  useLayoutEffect(() => {
    const scroll = table.current?.parentElement;
    if (!scroll || !table.current?.tHead) return;
    const observer = new ResizeObserver(placeActions);
    observer.observe(scroll);
    observer.observe(table.current.tHead);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(placeActions, [children]);
  useLayoutEffect(() => {
    if (expanded) dialog.current?.showModal();
  }, [expanded]);

  return (
    <div className="chat-table-frame" onPointerEnter={placeActions} onFocusCapture={placeActions}>
      <div className="chat-table-actions" ref={actions}>
        <IconButton label="复制表格" onClick={() => table.current && copyTable(table.current)}>
          <Icon name="copy" size={16} />
        </IconButton>
        <IconButton label="展开表格" aria-haspopup="dialog" onClick={() => setExpanded(true)}>
          <Icon name="maximize" size={16} />
        </IconButton>
      </div>
      <div
        className="chat-table-scroll"
        onScroll={placeActions}
        inert={expanded}
        aria-hidden={expanded || undefined}
      >
        <table ref={table}>{children}</table>
      </div>
      {expanded && (
        <dialog
          ref={dialog}
          className="chat-table-dialog"
          aria-label="展开的表格"
          onClose={() => setExpanded(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.stopPropagation();
          }}
        >
          <div className="hp-dialog-header">
            <span className="hp-dialog-title">表格</span>
            <IconButton label="关闭表格" autoFocus onClick={() => dialog.current?.close()}>
              <Icon name="close" size={18} />
            </IconButton>
          </div>
          <div className="chat-table-scroll">
            <table>{children}</table>
          </div>
        </dialog>
      )}
    </div>
  );
}
