import { t } from './i18n.js';
import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import './panel-resize.css';

export function parsePreferredPanelWidth<T extends number | null>(
  raw: string | null,
  fallback: T,
  min: number,
  max: number,
): number | T {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    if (typeof value !== 'object' || value === null) return fallback;
    const record = value as Record<string, unknown>;
    return record.version === 1 &&
      typeof record.width === 'number' &&
      Number.isFinite(record.width) &&
      Number.isInteger(record.width) &&
      record.width >= min &&
      record.width <= max
      ? record.width
      : fallback;
  } catch {
    return fallback;
  }
}

export function resolvePanelLayout(input: {
  parentWidth: number;
  preferredWidth: number;
  min: number;
  max: number;
  minRemaining: number;
  reservedSize?: number;
  overlaySize: number;
  defaultFraction?: number;
}) {
  const available = Math.max(0, Math.floor(input.parentWidth - (input.reservedSize ?? 0)));
  const maximum = Math.min(input.max, Math.max(0, available - input.minRemaining));
  const overlay = maximum < input.min;
  const preferred =
    input.defaultFraction === undefined
      ? input.preferredWidth
      : Math.min(input.preferredWidth, Math.round(available * input.defaultFraction));
  return {
    maximum,
    overlay,
    width: overlay
      ? Math.min(input.overlaySize, available)
      : Math.max(input.min, Math.min(preferred, maximum)),
  };
}

interface Options {
  panelRef: RefObject<HTMLElement | null>;
  getContainer: (panel: HTMLElement) => HTMLElement | null;
  storageKey: string;
  edge: 'start' | 'end';
  min: number;
  max: number;
  defaultSize: number;
  /** With no saved size, use this share of the container up to defaultSize. */
  defaultFraction?: number;
  minRemaining: number;
  reservedSize?: number;
  disabled?: boolean;
  overlaySize?: number;
  /**
   * Dragging past this width (below the minimum) dismisses the panel instead of
   * stopping at the minimum, the way the reference sidebar closes.
   */
  collapseAt?: number;
  onCollapse?: () => void;
}
type Session = {
  pointerId: number;
  element: HTMLElement;
  startX: number;
  startWidth: number;
  zoom: number;
  originalPreference: number | null;
  candidate: number;
  changed: boolean;
  escape: (event: KeyboardEvent) => void;
};
let activeSession: object | null = null;

/** Pointer coordinates are viewport pixels. Panel limits and saved widths are layout pixels. */
export function draggedPanelWidth(
  startWidth: number,
  viewportDelta: number,
  zoom: number,
  edge: Options['edge'],
) {
  const direction = edge === 'end' ? 1 : -1;
  return startWidth + (direction * viewportDelta) / zoom;
}

function fixedPanelInset(panel: HTMLElement, container: HTMLElement, paddingRight: number) {
  const style = getComputedStyle(panel);
  const inset = parseFloat(style.right);
  if (style.position !== 'fixed' || !Number.isFinite(inset)) return 0;
  const right =
    container.getBoundingClientRect().left +
    (container.clientLeft + container.clientWidth - paddingRight) * (container.currentCSSZoom || 1);
  const gap =
    (container.ownerDocument.documentElement.clientWidth - right) / (panel.currentCSSZoom || 1);
  return Math.max(0, inset - gap);
}

function readPreferredWidth({ storageKey, min, max }: Options) {
  try {
    return parsePreferredPanelWidth(localStorage.getItem(storageKey), null, min, max);
  } catch {
    return null;
  }
}

export function usePanelResize(options: Options) {
  const config = useRef(options);
  config.current = options;
  const [preferredWidth, setPreferredWidth] = useState(() => readPreferredWidth(options));
  const preference = useRef(preferredWidth);
  preference.current = preferredWidth;
  const [liveWidth, setLiveWidth] = useState<number | null>(null);
  const [parentWidth, setParentWidth] = useState<number | null>(null);
  const [fixedInset, setFixedInset] = useState(0);
  const [visible, setVisible] = useState(false);
  const [resizing, setResizing] = useState(false);
  const session = useRef<Session | null>(null);
  const owner = useRef({});
  const layout = resolvePanelLayout({
    parentWidth:
      parentWidth ?? options.defaultSize + options.minRemaining + (options.reservedSize ?? 0),
    preferredWidth: liveWidth ?? preferredWidth ?? options.defaultSize,
    ...(liveWidth === null && preferredWidth === null && options.defaultFraction !== undefined
      ? { defaultFraction: options.defaultFraction }
      : {}),
    min: options.min,
    max: options.max,
    minRemaining: options.minRemaining,
    reservedSize: (options.reservedSize ?? 0) + fixedInset,
    overlaySize: options.overlaySize ?? options.defaultSize,
  });
  const enabled = visible && parentWidth !== null && !options.disabled && !layout.overlay;
  const current = useRef({ ...layout, enabled });
  current.current = { ...layout, enabled };
  const persist = (width: number) => {
    const value = Math.round(Math.max(config.current.min, Math.min(width, config.current.max)));
    preference.current = value;
    setPreferredWidth(value);
    try {
      localStorage.setItem(config.current.storageKey, JSON.stringify({ version: 1, width: value }));
    } catch {
      /* A local visual preference never blocks task actions. */
    }
  };
  const finish = (commit: boolean) => {
    const value = session.current;
    if (!value) return;
    session.current = null;
    document.removeEventListener('keydown', value.escape, true);
    if (activeSession === owner.current) {
      activeSession = null;
      document.documentElement.classList.remove('panel-is-resizing');
    }
    if (value.element.hasPointerCapture(value.pointerId))
      value.element.releasePointerCapture(value.pointerId);
    setLiveWidth(null);
    setResizing(false);
    if (commit && value.changed) persist(value.candidate);
    else {
      preference.current = value.originalPreference;
      setPreferredWidth(value.originalPreference);
    }
  };
  useLayoutEffect(() => {
    const panel = options.panelRef.current;
    const container = panel ? config.current.getContainer(panel) : null;
    if (!panel || !container) return;
    const measure = () => {
      const style = getComputedStyle(container);
      const left = parseFloat(style.paddingLeft || '0');
      const right = parseFloat(style.paddingRight || '0');
      setFixedInset(fixedPanelInset(panel, container, right));
      setParentWidth(Math.max(0, container.clientWidth - left - right));
      setVisible(panel.getClientRects().length > 0);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(panel);
    measure();
    return () => {
      observer.disconnect();
      finish(false);
    };
  }, [options.panelRef, options.storageKey]);
  useLayoutEffect(() => {
    if (!enabled) finish(false);
  }, [enabled]);
  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !current.current.enabled || activeSession !== null) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    const escape = (key: KeyboardEvent) => {
      if (key.key !== 'Escape' || key.isComposing || key.keyCode === 229 || key.repeat) return;
      key.preventDefault();
      key.stopPropagation();
      finish(false);
    };
    session.current = {
      pointerId: event.pointerId,
      element: event.currentTarget,
      startX: event.clientX,
      startWidth: current.current.width,
      zoom: event.currentTarget.currentCSSZoom || 1,
      originalPreference: preference.current,
      candidate: current.current.width,
      changed: false,
      escape,
    };
    activeSession = owner.current;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      session.current = null;
      activeSession = null;
      return;
    }
    document.addEventListener('keydown', escape, true);
    document.documentElement.classList.add('panel-is-resizing');
    setResizing(true);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const value = session.current;
    if (!value || event.pointerId !== value.pointerId) return;
    const raw = draggedPanelWidth(
      value.startWidth,
      event.clientX - value.startX,
      value.zoom,
      config.current.edge,
    );
    const { collapseAt, onCollapse } = config.current;
    if (collapseAt !== undefined && onCollapse && raw <= collapseAt) {
      finish(false);
      onCollapse();
      return;
    }
    const width = Math.round(Math.max(config.current.min, Math.min(current.current.maximum, raw)));
    value.candidate = width;
    value.changed ||= width !== value.startWidth;
    setLiveWidth(width);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (
      !current.current.enabled ||
      session.current ||
      event.defaultPrevented ||
      event.metaKey ||
      event.altKey ||
      event.ctrlKey ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    const direction = config.current.edge === 'end' ? 1 : -1;
    const step = event.shiftKey ? 40 : 10;
    const width =
      event.key === 'Home'
        ? config.current.min
        : event.key === 'End'
          ? current.current.maximum
          : current.current.width + (event.key === 'ArrowRight' ? step : -step) * direction;
    persist(Math.max(config.current.min, Math.min(width, current.current.maximum)));
  };
  const reset = () => {
    if (!current.current.enabled || session.current) return;
    preference.current = null;
    setPreferredWidth(null);
    try {
      localStorage.removeItem(config.current.storageKey);
    } catch {
      /* Reset still applies to this window. */
    }
  };
  return {
    width: layout.width,
    preferredWidth,
    overlay: layout.overlay,
    enabled,
    resizing,
    edge: options.edge,
    min: options.min,
    maximum: layout.maximum,
    style: { '--panel-resize-width': `${layout.width}px` } as CSSProperties,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
        if (event.pointerId === session.current?.pointerId) finish(true);
      },
      onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => {
        if (event.pointerId === session.current?.pointerId) finish(false);
      },
      onLostPointerCapture: () => finish(false),
      onKeyDown,
      onDoubleClick: reset,
    },
  };
}
export function PanelResizeHandle({
  resize,
  label,
}: {
  resize: ReturnType<typeof usePanelResize>;
  label: string;
}) {
  if (!resize.enabled) return null;
  return (
    <div
      {...resize.handlers}
      className={'panel-resize-handle' + (resize.resizing ? ' is-resizing' : '')}
      data-edge={resize.edge}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={resize.min}
      aria-valuemax={resize.maximum}
      aria-valuenow={resize.width}
      aria-valuetext={t('{width} 像素', { width: resize.width })}
      tabIndex={0}
      title={t('拖动调整宽度；方向键微调，Shift 加速，Home/End 到边界，双击复位')}
    />
  );
}
