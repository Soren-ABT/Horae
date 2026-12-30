import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type CSSProperties,
  type KeyboardEvent as ReactKey,
} from 'react';
import { t, locale } from '../../i18n.js';
import { Icon, type IconName } from '../../icons.js';
import { viewportOffset } from '../../scroll-geometry.js';
import { modalSelector, visibleElement, visibleSurface } from '../../ui/focus-surface.js';
import {
  currentLandmark,
  markerWindow,
  outlineInset,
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
type Row = Landmark & { key: number };
const empty: Row[] = [];

// Identify a destination by its transcript node. An earlier message may arrive
// while arrowing through the sheet, shifting every subsequent numeric index.
function rowIdentity() {
  const keys = new WeakMap<HTMLElement, number>();
  let next = 0;
  return (item: Landmark): Row => {
    if (!keys.has(item.node)) keys.set(item.node, ++next);
    return { ...item, key: keys.get(item.node)! };
  };
}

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
    let visible = false;
    const identify = rowIdentity();
    const scrollable = () => host.clientHeight > 90 && host.scrollHeight - host.clientHeight > 96;
    const measure = () =>
      setCapacity(Math.min(21, Math.max(3, Math.floor(host.clientHeight / 21))));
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
      visible = scrollable();
      const next = visible ? outlineOf(column).map(identify) : empty;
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
        measure();
      }
    };
    // Structural changes can arrive in bursts. Plain token updates in a
    // paragraph, gutter animations and the active index never rescan the page.
    const schedule = () => {
      if (!timer) timer = window.setTimeout(collect, 110);
    };
    const resize = new ResizeObserver(() => {
      if (scrollable() !== visible) schedule();
      else if (visible) {
        measure();
        follow();
      }
    });
    resize.observe(host);
    resize.observe(column);
    const change = new MutationObserver((records) => {
      for (const { target, type } of records) {
        const el = target instanceof Element ? target : target.parentElement;
        if (
          type === 'attributes' &&
          !el?.matches(
            '.read-sequence-toggle,.read-sequence-body,.flow-burst,.flow-narration,.chat-message',
          )
        )
          continue;
        if (
          !el ||
          type === 'attributes' ||
          el === column ||
          el.parentElement === column ||
          el.matches('.chat-message > .chat-content,.read-sequence-body') ||
          el.closest(
            'h1,h2,h3,h4,h5,h6,.flow-summary,.flow-narration,.change-inline-head,.read-sequence-toggle,.code-block-language,th,.chat-message > .chat-content > p:first-child',
          )
        ) {
          schedule();
          break;
        }
      }
    });
    change.observe(column, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['hidden', 'data-tone', 'aria-expanded'],
    });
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
  const top = viewportOffset(host, node.getBoundingClientRect().top);
  host.scrollTop += top - outlineInset(host.clientHeight);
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

function useOutlineReturnFocus(anchor: RefObject<HTMLButtonElement | null>, view: View) {
  useLayoutEffect(() => {
    const nav = anchor.current?.parentElement;
    const host = view.current;
    if (!nav || !host) return;
    const doc = nav.ownerDocument;
    return () => {
      if (!nav.contains(doc.activeElement)) return;
      // A correction can shrink the transcript until it no longer needs an
      // outline. Wait for React to detach refs and install any new focus owner.
      queueMicrotask(() => {
        if (
          !nav.isConnected &&
          view.current === host &&
          doc.activeElement === doc.body &&
          visibleElement(host) &&
          !visibleSurface(modalSelector)
        )
          host.focus({ preventScroll: true });
      });
    };
  }, [anchor, view]);
}

function navigateOutline(event: ReactKey, panel: HTMLElement, current: number) {
  const buttons = Array.from(panel.querySelectorAll('button'));
  const n = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const page = Math.max(
    1,
    Math.floor(panel.clientHeight / Math.max(1, buttons[0]?.offsetHeight ?? 1)) - 1,
  );
  const next: Record<string, number> = {
    Home: 0,
    End: buttons.length - 1,
    ArrowDown: n === -1 ? current : (n + 1) % buttons.length,
    ArrowUp: n === -1 ? current : (n - 1 + buttons.length) % buttons.length,
    PageDown: Math.min(buttons.length - 1, (n === -1 ? current : n) + page),
    PageUp: Math.max(0, (n === -1 ? current : n) - page),
  };
  if (!Object.hasOwn(next, event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  buttons[next[event.key]!]?.focus();
}

function OutlinePanel({
  items,
  current,
  capacity,
  view,
}: {
  items: Row[];
  current: number;
  capacity: number;
  view: View;
}) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  useOutlineReturnFocus(anchor, view);
  const panel = useRef<HTMLDivElement>(null);
  const hover = useRef(0);
  const [mode, setMode] = useState<'hidden' | 'hover' | 'open'>('hidden');
  const lastMode = useRef(mode);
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
    const opening = lastMode.current !== mode;
    lastMode.current = mode;
    if (!open || !panel.current) return;
    // Keep the focused destination on insertion. If it disappeared entirely,
    // recover at the current reading position instead of stranding focus on body.
    if (!opening && (mode !== 'open' || document.activeElement !== document.body)) return;
    const row = panel.current.querySelector<HTMLButtonElement>('[aria-current]');
    if (!row) return;
    panel.current.scrollTop = row.offsetTop - (panel.current.clientHeight - row.offsetHeight) / 2;
    if (mode === 'open') row.focus({ preventScroll: true });
  }, [mode, items, open]);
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
        if (event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
        if (mode !== 'open' && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
          event.preventDefault();
          clearTimeout(hover.current);
          setMode('open');
        } else if (open && panel.current) navigateOutline(event, panel.current, current);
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
        <span
          className="outline-track"
          aria-hidden="true"
          style={{ '--outline-position': current - start } as CSSProperties}
        >
          {items.slice(start, start + capacity).map((item, i) => (
            <i key={i} data-kind={item.kind} />
          ))}
        </span>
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
            {items.map(({ node, kind, label, key }, index) => (
              <button
                key={key}
                type="button"
                data-kind={kind}
                data-level={kind === 'heading' ? node.tagName : undefined}
                aria-current={index === current ? 'location' : undefined}
                tabIndex={-1}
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
