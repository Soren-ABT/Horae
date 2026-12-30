import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { t, useInterfaceLanguage } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { viewportOffset } from '../../scroll-geometry.js';
import { IconButton } from '../../design/primitives.js';
import type { SummaryProps } from './summary-disclosure.js';
import { SelectableReply } from './selectable-reply.js';
import { useReadingPlace, type ReadingPlaces } from './summary-reading-place.js';
import { useSummarySearch } from './summary-search.js';
import { useSummaryScroll } from './use-summary-scroll.js';
import './summary-reader.css';

export function SummaryCopy({ text }: { text: string }) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(''), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);
  return (
    <span className="summary-copy">
      <IconButton
        label={t('复制思考摘要')}
        onClick={async () => {
          try {
            await window.horae.copyText({ text });
            setStatus('ok');
          } catch {
            setStatus('error');
          }
        }}
      >
        <Icon name={status === 'ok' ? 'check' : status ? 'alert' : 'copy'} size={15} />
      </IconButton>
      <span role="status">
        {status === 'ok' ? t('已复制思考摘要') : status ? t('复制失败') : ''}
      </span>
    </span>
  );
}
export function SummaryLimit() {
  return (
    <p className="summary-limit">
      <Icon name="alert" size={14} />
      {t('摘要过长，仅保留了开头部分。')}
    </p>
  );
}

function useSections(view: RefObject<HTMLDivElement | null>, source: boolean) {
  const [sections, setSections] = useState<HTMLElement[]>([]);
  const [active, setActive] = useState(0);
  const pinned = useRef<{ index: number; top: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const node = view.current;
    if (!node || source) {
      setSections([]);
      return;
    }
    pinned.current = undefined;
    let entries: HTMLElement[] = [];
    let timer = 0;
    const update = () => {
      if (!entries.length || !node.clientHeight) return;
      const target = pinned.current;
      if (target && target.index < entries.length && Math.abs(node.scrollTop - target.top) < 1)
        return;
      pinned.current = undefined;
      const line = node.getBoundingClientRect().top + 52 * (node.currentCSSZoom || 1);
      let low = 0,
        high = entries.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (entries[mid]!.getBoundingClientRect().top <= line) low = mid + 1;
        else high = mid;
      }
      setActive(
        node.scrollTop > 0 && node.scrollHeight - node.scrollTop - node.clientHeight < 2
          ? entries.length - 1
          : Math.max(0, low - 1),
      );
    };
    const collect = () => {
      timer = 0;
      entries = Array.from(
        node.querySelectorAll<HTMLElement>(
          '.chat-content > :is(h1,h2,h3,h4,h5,h6,p:has(> strong:only-child))',
        ),
      ).filter((el) => {
        const title = el.textContent.trim();
        return title && (el.tagName !== 'P' || title === el.firstElementChild?.textContent.trim());
      });
      setSections(entries);
      update();
    };
    const observer = new MutationObserver(() => {
      if (!timer) timer = window.setTimeout(collect, 180);
    });
    observer.observe(node, { subtree: true, childList: true, characterData: true });
    const resize = new ResizeObserver(update);
    resize.observe(node);
    node.addEventListener('scroll', update, { passive: true });
    collect();
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      resize.disconnect();
      node.removeEventListener('scroll', update);
    };
  }, [view, source]);
  // At the end of the document several headings may share the same scroll
  // position. Honor a directory click until the reader actually scrolls.
  const select = (index: number, top: number) => {
    pinned.current = { index, top };
    setActive(index);
  };
  return { sections, active, select };
}

function findShortcut(event: KeyboardEvent) {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'f'
  );
}

export function SummaryReader({
  text,
  thinking = false,
  truncated,
  keyId,
  places,
  close,
}: SummaryProps & { keyId: string; places: ReadingPlaces; close: () => void }) {
  useInterfaceLanguage();
  const id = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState(() => places.get(keyId)?.source ?? false);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const scroll = useSummaryScroll(viewport, true, thinking && !finding, false);
  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    viewport.current?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);
  const { sections, active, select } = useSections(viewport, source);
  useReadingPlace(viewport, places, keyId, source, !source && sections.length > 1);
  // A find result owns the destination after both the saved reading point
  // and the outline's final width have been applied for this mode.
  const matches = useSummarySearch(viewport, query, source);
  useLayoutEffect(() => {
    if (finding) search.current?.focus();
  }, [finding]);
  const finishFind = () => {
    setQuery('');
    setFinding(false);
    modal.current?.querySelector<HTMLButtonElement>('.summary-search-toggle')?.focus();
  };
  const jump = (i: number) => {
    const el = sections[i],
      view = viewport.current;
    if (!el || !view) return;
    scroll.following.current = false;
    view.scrollTop += viewportOffset(view, el.getBoundingClientRect().top) - 28;
    select(i, view.scrollTop);
    view.focus({ preventScroll: true });
  };
  const labels = sections.map((el) => el.textContent.trim().slice(0, 120));
  return createPortal(
    <dialog
      className="summary-reader"
      ref={modal}
      closedby="any"
      aria-label={t('摘要阅读器')}
      aria-modal="true"
      onClose={(event) => {
        if (event.target === event.currentTarget && !event.currentTarget.open) close();
      }}
      onCancel={(event) => {
        if (event.target === event.currentTarget && finding) {
          event.preventDefault();
          finishFind();
        }
      }}
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('dialog') !== modal.current)
          return;
        if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented)
          return;
        if (event.key === 'Escape') {
          if (event.currentTarget.querySelector('select:open')) return;
          event.stopPropagation();
          event.preventDefault();
          if (event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
            return;
          if (finding) finishFind();
          else modal.current?.close();
        }
        if (findShortcut(event.nativeEvent)) {
          event.stopPropagation();
          event.preventDefault();
          setFinding(true);
          search.current?.select();
        }
      }}
    >
      <SummaryReaderTools
        {...{
          thinking,
          text,
          source,
          finding,
          query,
          setQuery,
          finishFind,
          setFinding,
          search,
          modal,
          matches,
        }}
        changeSource={() => {
          scroll.following.current = false;
          setSource(!source);
        }}
      />
      <div className="summary-reader-main">
        <div className="summary-reader-progress" ref={scroll.progress} aria-hidden="true" />
        {sections.length > 1 && !source && <SummaryNavigation {...{ labels, active, jump }} />}
        <div
          className="summary-reader-view"
          tabIndex={0}
          role="region"
          aria-label={source ? t('摘要原文') : t('思考摘要')}
          ref={viewport}
        >
          <div className="summary-reader-document">
            {source ? (
              <pre className="summary-source">{text}</pre>
            ) : (
              <SelectableReply id={id} text={text} streaming={thinking} />
            )}
            {truncated && <SummaryLimit />}
          </div>
        </div>
        {scroll.long && (
          <button
            type="button"
            className="summary-reader-jump"
            aria-label={scroll.below ? t('回到摘要末尾') : t('直达开头')}
            title={scroll.below ? t('回到摘要末尾') : t('直达开头')}
            onClick={() => {
              if (scroll.below) scroll.resume();
              else if (viewport.current) {
                scroll.following.current = false;
                viewport.current.scrollTop = 0;
              }
            }}
          >
            <Icon name={scroll.below ? 'arrow-down' : 'arrow-up'} size={16} />
          </button>
        )}
      </div>
    </dialog>,
    document.body,
  );
}
function SummaryNavigation({
  labels,
  active,
  jump,
}: {
  labels: string[];
  active: number;
  jump: (i: number) => void;
}) {
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    nav.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  return (
    <>
      <nav ref={nav} aria-label={t('摘要目录')}>
        {labels.map((label, i) => (
          <button
            type="button"
            key={i}
            title={label}
            aria-current={i === active ? 'location' : undefined}
            onClick={() => jump(i)}
          >
            {label}
          </button>
        ))}
      </nav>
      <select
        aria-label={t('摘要目录')}
        value={active}
        onChange={(e) => jump(Number(e.target.value))}
      >
        {labels.map((label, i) => (
          <option key={i} value={i}>
            {label}
          </option>
        ))}
      </select>
    </>
  );
}
function SummaryReaderTools({
  thinking,
  text,
  source,
  finding,
  query,
  setQuery,
  finishFind,
  setFinding,
  search,
  modal,
  matches,
  changeSource,
}: {
  thinking: boolean;
  text: string;
  source: boolean;
  finding: boolean;
  query: string;
  setQuery: (s: string) => void;
  changeSource: () => void;
  finishFind: () => void;
  setFinding: (f: boolean) => void;
  search: RefObject<HTMLInputElement | null>;
  modal: RefObject<HTMLDialogElement | null>;
  matches: ReturnType<typeof useSummarySearch>;
}) {
  const { index, count, advance } = matches;
  return (
    <>
      <header className="summary-reader-head">
        <div className="summary-reader-title">
          <Icon name="thinking" size={18} running={thinking} />
          <strong>{thinking ? t('正在思考') : t('思考摘要')}</strong>
        </div>
        <IconButton
          label={t('搜索摘要')}
          className="summary-search-toggle"
          aria-pressed={finding}
          onClick={() => (finding ? finishFind() : setFinding(true))}
        >
          <Icon name="search" size={16} />
        </IconButton>
        <IconButton
          label={source ? t('显示排版') : t('切换到原文')}
          aria-pressed={source}
          onClick={changeSource}
        >
          <Icon name={source ? 'book-open' : 'code'} size={16} />
        </IconButton>
        <SummaryCopy text={text} />
        <IconButton label={t('关闭摘要阅读器')} onClick={() => modal.current?.close()}>
          <Icon name="close" size={17} />
        </IconButton>
      </header>
      {finding && (
        <div className="summary-find">
          <input
            ref={search}
            type="search"
            aria-label={t('搜索摘要')}
            placeholder={t('搜索摘要')}
            value={query}
            maxLength={512}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229 &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.altKey
              ) {
                event.preventDefault();
                advance(event.shiftKey ? -1 : 1);
              }
            }}
          />
          <small role="status">
            {query ? (count ? String(index + 1) + ' / ' + count : t('未找到匹配项')) : ''}
          </small>
          <IconButton label={t('上一个匹配项')} disabled={!count} onClick={() => advance(-1)}>
            <Icon name="arrow-up" size={15} />
          </IconButton>
          <IconButton label={t('下一个匹配项')} disabled={!count} onClick={() => advance(1)}>
            <Icon name="arrow-down" size={15} />
          </IconButton>
          <IconButton label={t('关闭查找')} onClick={finishFind}>
            <Icon name="close" size={15} />
          </IconButton>
        </div>
      )}
    </>
  );
}
