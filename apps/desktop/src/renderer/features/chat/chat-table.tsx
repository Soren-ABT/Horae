import { t, useInterfaceLanguage } from '../../i18n.js';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { IconButton } from '../../design/primitives.js';
import { Icon } from '../../icons.js';
import { viewportOffset } from '../../scroll-geometry.js';
import { toast } from '../../ui/toast.js';
import './chat-table-actions.css';

function copyTable(table: HTMLTableElement, announce?: (success: boolean) => void) {
  const rows = Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell) => {
      const text = cell.innerText;
      return /["\t\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
    }).join('\t'),
  );
  void window.horae
    .copyText({ text: rows.join('\r\n') })
    .then(() => (announce ? announce(true) : toast({ title: t('已复制表格'), tone: 'success' })))
    .catch((error) =>
      announce
        ? announce(false)
        : toast({ title: t('复制失败'), description: String(error), tone: 'error' }),
    );
}

// A modal blocks the shell's toast region, so acknowledge this copy locally.
function ExpandedCopy({ table }: { table: RefObject<HTMLTableElement | null> }) {
  const [done, setDone] = useState<boolean>();
  useEffect(() => {
    if (done === undefined) return;
    const timer = window.setTimeout(() => setDone(undefined), 1600);
    return () => window.clearTimeout(timer);
  }, [done]);
  return (
    <>
      <span className="chat-table-copy-note" role="status">
        {done === undefined ? '' : done ? t('已复制表格') : t('复制失败')}
      </span>
      <IconButton
        label={t('复制表格')}
        onClick={() => table.current && copyTable(table.current, setDone)}
      >
        <Icon name={done ? 'check' : 'copy'} size={16} />
      </IconButton>
    </>
  );
}

// A row label is useful while panning wide results, unless it would take up
// most of the viewport itself. Keep scroll feedback out of React's render path.
function useTableViewport(ref: RefObject<HTMLTableElement | null>, active: boolean) {
  useLayoutEffect(() => {
    const table = ref.current;
    const scroll = table?.parentElement;
    const first = table?.tHead?.rows[0]?.cells[0];
    if (!active || !table || !scroll || !first) return;
    const edges = () => {
      const offset = Math.abs(scroll.scrollLeft);
      scroll.toggleAttribute('data-panned', offset > 1);
      scroll.toggleAttribute('data-more', offset + scroll.clientWidth < scroll.scrollWidth - 1);
    };
    const observer = new ResizeObserver(() => {
      const wide = scroll.scrollWidth > scroll.clientWidth + 1;
      scroll.toggleAttribute('data-freeze', wide && first.offsetWidth <= scroll.clientWidth * 0.4);
      scroll.toggleAttribute('data-tall-heading', first.offsetHeight > scroll.clientHeight / 2);
      if (wide || scroll.scrollHeight > scroll.clientHeight + 1) scroll.tabIndex = 0;
      else scroll.removeAttribute('tabindex');
      edges();
    });
    observer.observe(scroll);
    observer.observe(first);
    observer.observe(table);
    scroll.addEventListener('scroll', edges);
    return () => {
      observer.disconnect();
      scroll.removeEventListener('scroll', edges);
    };
  }, [ref, active]);
}

// When a long table is already partway through the viewport, open its expanded
// view at the row being read. A table opened at its header starts at the top.
function revealTableRow(small: HTMLTableElement, large: HTMLTableElement) {
  const view = small.closest<HTMLElement>('.chat-scroll,.side-chat-scroll');
  const expanded = large.parentElement;
  if (!view || !expanded) return;
  const bounds = view.getBoundingClientRect();
  const table = small.getBoundingClientRect();
  if (table.top >= bounds.top || table.bottom <= bounds.top) return;
  const middle = (bounds.top + Math.min(bounds.bottom, table.bottom)) / 2;
  let low = 0,
    high = small.rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (small.rows[mid]!.getBoundingClientRect().bottom < middle) low = mid + 1;
    else high = mid;
  }
  const target = large.rows[low];
  if (!target || low === 0) return;
  const head = large.tHead?.offsetHeight ?? 0;
  const room = expanded.clientHeight;
  const center = (room + (head > room / 2 ? 0 : head)) / 2;
  const row = target.getBoundingClientRect();
  expanded.scrollTop +=
    viewportOffset(expanded, row.top) + Math.min(target.offsetHeight / 2, room - center) - center;
}

export function ChatTable({ children }: { children?: ReactNode }) {
  useInterfaceLanguage();
  const [expanded, setExpanded] = useState(false);
  const table = useRef<HTMLTableElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const large = useRef<HTMLTableElement>(null);
  useTableViewport(table, true);
  useTableViewport(large, expanded);

  // Keep the header readable even when the last visible column is scrolled or right-aligned.
  function placeActions() {
    const header = table.current?.tHead;
    const toolbar = actions.current;
    if (!header || !toolbar || !toolbar.closest('.chat-table-frame:is(:hover,:focus-within)'))
      return;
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
    if (!expanded) return;
    dialog.current?.showModal();
    dialog.current?.querySelector<HTMLButtonElement>('.chat-table-close')?.focus();
    const small = table.current?.parentElement;
    const big = large.current?.parentElement;
    if (small && big && small.scrollLeft) {
      big.scrollLeft =
        (small.scrollLeft * (big.scrollWidth - big.clientWidth)) /
        Math.max(1, small.scrollWidth - small.clientWidth);
    }
    if (table.current && large.current) revealTableRow(table.current, large.current);
  }, [expanded]);

  return (
    <div className="chat-table-frame" onPointerEnter={placeActions} onFocusCapture={placeActions}>
      <div className="chat-table-tools">
        <div className="chat-table-actions" ref={actions}>
          <IconButton
            label={t('复制表格')}
            onClick={() => table.current && copyTable(table.current)}
          >
            <Icon name="copy" size={16} />
          </IconButton>
          <IconButton
            label={t('展开表格')}
            aria-haspopup="dialog"
            onClick={() => setExpanded(true)}
          >
            <Icon name="maximize" size={16} />
          </IconButton>
        </div>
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
          aria-label={t('展开的表格')}
          onClose={() => setExpanded(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.stopPropagation();
          }}
        >
          <div className="hp-dialog-header">
            <span className="hp-dialog-title">{t('表格')}</span>
            <ExpandedCopy table={large} />
            <IconButton
              label={t('关闭表格')}
              className="chat-table-close"
              onClick={() => dialog.current?.close()}
            >
              <Icon name="close" size={18} />
            </IconButton>
          </div>
          <div className="chat-table-scroll">
            <table ref={large}>{children}</table>
          </div>
        </dialog>
      )}
    </div>
  );
}
