import { t } from '../../i18n.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  SideBrowserBounds,
  SideBrowserInput,
  SideBrowserState,
} from '../../../../../../packages/contracts/src/side-browser.js';

function visibleBounds(viewport: HTMLElement): SideBrowserBounds | null {
  const bounds = viewport.getBoundingClientRect();
  const x = Math.max(0, Math.ceil(bounds.left));
  const y = Math.max(0, Math.ceil(bounds.top));
  const right = Math.min(window.innerWidth, Math.floor(bounds.right));
  const bottom = Math.min(window.innerHeight, Math.floor(bounds.bottom));
  if (right <= x + 2 || bottom <= y + 2) return null;
  // A native child view sits above HTML. Yield to the renderer when a dialog covers its slot.
  if (document.elementFromPoint((x + right) / 2, (y + bottom) / 2) !== viewport) return null;
  return { x, y, width: right - x, height: bottom - y };
}

function useSideBrowserLayout(viewportId: string, viewport: HTMLElement | null, drawing: boolean) {
  useEffect(() => {
    if (!viewport || !drawing) return;
    let queued = false;
    let active = true;
    let previous: string | undefined;
    const sync = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!active) return;
        const bounds = visibleBounds(viewport);
        const next = JSON.stringify(bounds);
        if (previous === next) return;
        previous = next;
        void window.horae.sideBrowser({ action: 'LAYOUT', viewportId, bounds }).catch(() => {});
      });
    };
    const resize = new ResizeObserver(sync);
    resize.observe(viewport);
    const overlays = new MutationObserver(sync);
    overlays.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'hidden', 'class', 'aria-hidden', 'aria-modal', 'style'],
    });
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    sync();
    return () => {
      active = false;
      resize.disconnect();
      overlays.disconnect();
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
      void window.horae.sideBrowser({ action: 'LAYOUT', viewportId, bounds: null }).catch(() => {});
    };
  }, [viewportId, viewport, drawing]);
}

type SideBrowserAction = Exclude<SideBrowserInput['action'], 'LAYOUT' | 'NAVIGATE'>;

export function useSideBrowser(viewportId: string) {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const [page, setPage] = useState<SideBrowserState | null>(null);
  const [browserError, setBrowserError] = useState('');
  const request = useRef(0);
  const send = useCallback(async (input: SideBrowserInput) => {
    const version = ++request.current;
    try {
      const state = await window.horae.sideBrowser(input);
      if (version === request.current) setPage(state);
    } catch (error) {
      if (version === request.current)
        setBrowserError(error instanceof Error ? error.message : t('无法连接侧栏浏览器。'));
    }
  }, []);
  const command = useCallback(
    (action: SideBrowserAction) => {
      setBrowserError('');
      return send({ action, viewportId });
    },
    [send, viewportId],
  );
  const navigate = useCallback(
    (url: string) => {
      setBrowserError('');
      return send({ action: 'NAVIGATE', url, viewportId });
    },
    [send, viewportId],
  );
  useEffect(() => {
    let frame = 0;
    const read = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        void send({ action: 'READ', viewportId });
      });
    };
    const dispose = window.horae.onEvent((event) => {
      if (
        event.type === 'browser.changed' ||
        (event.type === 'sideBrowser.changed' && event.payload.viewportId === viewportId)
      )
        read();
    });
    read();
    return () => {
      request.current++;
      cancelAnimationFrame(frame);
      dispose();
    };
  }, [send, viewportId]);
  useSideBrowserLayout(viewportId, viewport, !!page && !page.error);
  return { page, command, navigate, setViewport, browserError, setBrowserError };
}
