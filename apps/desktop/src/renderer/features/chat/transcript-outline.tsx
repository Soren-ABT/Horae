import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { t, locale } from '../../i18n.js';
import { Icon, type IconName } from '../../icons.js';
import {
  currentLandmark,
  markerWindow,
  outlineOf,
  type Landmark,
} from './transcript-outline-model.js';
import './transcript-outline.css';

const glyphs = {
  question: 'message',
  answer: 'writing',
  work: 'tools',
  warning: 'alert',
  change: 'diff',
  table: 'table',
  code: 'code',
  heading: 'book-open',
} satisfies Record<Landmark['kind'], IconName>;
type View = RefObject<HTMLDivElement | null>;
const empty: Landmark[] = [];

function useOutline(view: View) {
  const language = locale();
  const [items, setItems] = useState(empty);
  const [current, setCurrent] = useState(0);
  const [capacity, setCapacity] = useState(12);
  useLayoutEffect(() => {
    const host = view.current;
    const column = host?.firstElementChild;
    if (!host || !column) return;
    let list = empty;
    let timer = 0,
      frame = 0;
    const follow = () => {
      if (!list.length || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (list.length) setCurrent(currentLandmark(host, list));
      });
    };
    const collect = () => {
      timer = 0;
      const scrollable = host.clientHeight > 90 && host.scrollHeight - host.clientHeight > 96;
      const next = scrollable ? outlineOf(column) : empty;
      if (
        next.length !== list.length ||
        next.some(
          ({ node, label, kind }, i) =>
            list[i]?.node !== node || list[i]?.label !== label || list[i]?.kind !== kind,
        )
      ) {
        list = next;
        setItems(next);
      }
      if (list.length) {
        setCurrent(currentLandmark(host, list));
        setCapacity(Math.min(21, Math.max(3, Math.floor(host.clientHeight / 21))));
      }
    };
    // Structural changes can arrive in bursts. Plain token updates in a
    // paragraph, gutter animations and the active index never rescan the page.
    const schedule = () => {
      if (!timer) timer = window.setTimeout(collect, 110);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(host);
    resize.observe(column);
    const change = new MutationObserver((records) => {
      for (const { target } of records) {
        const el = target instanceof Element ? target : target.parentElement;
        if (
          !el ||
          el === column ||
          el.parentElement === column ||
          el.matches('.chat-message > .chat-content') ||
          el.closest(
            'h1,h2,h3,h4,h5,h6,.flow-summary,.code-block-language,th,.from-assistant > .chat-content > p:first-child',
          )
        ) {
          schedule();
          break;
        }
      }
    });
    change.observe(column, { subtree: true, childList: true, characterData: true });
    host.addEventListener('scroll', follow, { passive: true });
    collect();
    return () => {
      resize.disconnect();
      change.disconnect();
      host.removeEventListener('scroll', follow);
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [view, language]);
  return { items, current, capacity };
}

function reveal(host: HTMLDivElement, node: HTMLElement) {
  if (!host.contains(node) || !node.getClientRects().length) return;
  const top = node.getBoundingClientRect().top - host.getBoundingClientRect().top;
  host.scrollTop += top - Math.min(34, host.clientHeight * 0.1);
  host.focus({ preventScroll: true });
  if (
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
    document.documentElement.dataset.motion !== 'reduced'
  ) {
    node.animate(
      [
        { backgroundColor: 'var(--accent-soft)' },
        { backgroundColor: getComputedStyle(node).backgroundColor },
      ],
      {
        duration: 840,
        easing: 'ease-out',
      },
    );
  }
}

export function TranscriptOutline({ view }: { view: View }) {
  const { items, current, capacity } = useOutline(view);
  if (items.length < 2) return null;
  return <OutlinePanel items={items} current={current} capacity={capacity} view={view} />;
}

function OutlinePanel({
  items,
  current,
  capacity,
  view,
}: {
  items: Landmark[];
  current: number;
  capacity: number;
  view: View;
}) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const hover = useRef(0);
  const [mode, setMode] = useState<'hidden' | 'hover' | 'open'>('hidden');
  const open = mode !== 'hidden';
  const start = markerWindow(items.length, current, capacity);
  const close = () => {
    clearTimeout(hover.current);
    setMode('hidden');
  };
  useEffect(() => {
    const outside = (event: Event) => {
      if (event.target instanceof Node && !anchor.current?.parentElement?.contains(event.target))
        close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      if (mode === 'open') {
        event.preventDefault();
        event.stopPropagation();
        anchor.current?.focus({ preventScroll: true });
      }
      close();
    };
    if (open) {
      document.addEventListener('pointerdown', outside, true);
      document.addEventListener('focusin', outside);
      document.addEventListener('keydown', escape, true);
    }
    return () => {
      clearTimeout(hover.current);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [mode]);
  useLayoutEffect(() => {
    if (!open || !panel.current) return;
    const row = panel.current.querySelector<HTMLButtonElement>('[aria-current]');
    if (!row) return;
    panel.current.scrollTop = row.offsetTop - (panel.current.clientHeight - row.offsetHeight) / 2;
    if (mode === 'open') row.focus({ preventScroll: true });
  }, [mode]);
  return (
    <nav
      className="transcript-outline"
      aria-label={t('本页目录')}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse' && !open) {
          hover.current = window.setTimeout(() => setMode('hover'), 180);
        }
      }}
      onPointerLeave={() => {
        clearTimeout(hover.current);
        if (mode === 'hover') close();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close();
      }}
      onKeyDown={(event) => {
        if (
          !open ||
          event.nativeEvent.isComposing ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey
        )
          return;
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const buttons = Array.from(panel.current!.querySelectorAll('button'));
        const n = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const index =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? buttons.length - 1
              : n === -1
                ? current
                : n + (event.key === 'ArrowDown' ? 1 : -1);
        event.preventDefault();
        event.stopPropagation();
        buttons[(index + buttons.length) % buttons.length]?.focus();
      }}
    >
      <button
        className="outline-handle"
        type="button"
        ref={anchor}
        aria-label={t('本页目录')}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          clearTimeout(hover.current);
          setMode(mode === 'open' ? 'hidden' : 'open');
        }}
      >
        {items.slice(start, start + capacity).map((item, i) => (
          <span key={i} data-kind={item.kind} data-active={start + i === current || undefined} />
        ))}
      </button>
      {open && (
        <div className="outline-sheet" id={id}>
          <div className="outline-title">
            {t('本页目录')}
            <span>
              {current + 1} / {items.length}
            </span>
          </div>
          <div ref={panel} className="outline-items">
            {items.map(({ node, kind, label }, index) => (
              <button
                key={index}
                type="button"
                data-kind={kind}
                aria-current={index === current ? 'location' : undefined}
                tabIndex={index === current ? 0 : -1}
                title={label}
                onClick={() => {
                  close();
                  if (view.current) reveal(view.current, node);
                }}
              >
                <Icon name={glyphs[kind]} size={15} />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </nav>
  );
}
