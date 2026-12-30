import { readingSelection } from './transcript-motion.js';

// A button only controls the currently mounted live viewport. A historic page,
// a search result or a hidden React Activity has no live return action.
const actions = new WeakMap<HTMLElement, () => void>();
export function jumpToLatest(view: HTMLElement | null) {
  if (view) actions.get(view)?.();
}

type Acknowledged = Pick<Selection, 'anchorNode' | 'anchorOffset' | 'focusNode' | 'focusOffset'>;

// Chromium treats a link underneath the floating return button as visible.
// Keep the focused line just above the button without centring the transcript.
export function returnFocusClearance(view: HTMLElement, control: HTMLElement, button: HTMLElement) {
  const cover = button.getBoundingClientRect();
  let bottom = cover.top,
    top = cover.bottom;
  for (const rect of control.getClientRects()) {
    if (
      rect.left < cover.right &&
      rect.right > cover.left &&
      rect.top < cover.bottom &&
      rect.bottom > cover.top
    ) {
      bottom = Math.max(bottom, rect.bottom);
      top = Math.min(top, rect.top);
    }
  }
  if (bottom <= cover.top) return;
  const zoom = view.currentCSSZoom || 1;
  const scrollTop = view.scrollTop + (bottom - cover.top) / zoom + 8;
  // Reaching the final two pixels resumes streaming. If the focused line is
  // near the end, move the button instead, leaving the reading point intact.
  const limit = view.scrollHeight - view.clientHeight - 4;
  return scrollTop <= limit ? { scrollTop } : { lift: (cover.bottom - top) / zoom + 8 };
}

function watchReturnFocus(view: HTMLElement) {
  let raised: HTMLElement | undefined;
  const lower = (event?: Event) => {
    if (!raised) return;
    // A pointer press can move focus before the click reaches the button.
    if (event?.type === 'focusout' && (event as FocusEvent).relatedTarget === raised) return;
    raised.style.removeProperty('margin-block-end');
    raised.removeEventListener('blur', lower);
    view.removeEventListener('focusout', lower);
    view.removeEventListener('scroll', lower);
    raised = undefined;
  };
  const focused = (event: FocusEvent) => {
    lower();
    const control = event.target;
    if (
      !(control instanceof HTMLElement) ||
      !control.matches(':is(a[href],button,summary):focus-visible') ||
      control.closest('dialog,[popover],[role="menu"],[role="listbox"]') ||
      readingSelection(view)
    )
      return;
    const button = view.parentElement?.querySelector<HTMLElement>(
      ':scope > :is(.scroll-to-bottom,.side-chat-latest)',
    );
    if (!button) return;
    const move = returnFocusClearance(view, control, button);
    if (move?.scrollTop !== undefined) view.scrollTop = move.scrollTop;
    if (!move?.lift) return;
    raised = button;
    button.style.marginBlockEnd = move.lift + 'px';
    button.addEventListener('blur', lower);
    view.addEventListener('focusout', lower);
    view.addEventListener('scroll', lower, { passive: true });
  };
  view.addEventListener('focusin', focused);
  return () => {
    lower();
    view.removeEventListener('focusin', focused);
  };
}

export function bindTranscriptReturn(view: HTMLElement, onReturn: (top: number) => void) {
  const doc = view.ownerDocument;
  let acknowledged: Acknowledged | undefined;
  const selecting = () => {
    const selection = doc.getSelection();
    if (
      acknowledged &&
      selection &&
      !selection.isCollapsed &&
      selection.anchorNode === acknowledged.anchorNode &&
      selection.anchorOffset === acknowledged.anchorOffset &&
      selection.focusNode === acknowledged.focusNode &&
      selection.focusOffset === acknowledged.focusOffset
    )
      return false;
    acknowledged = undefined;
    return readingSelection(view, selection);
  };
  const selectionChanged = () => {
    if (acknowledged) selecting();
  };
  const jump = () => {
    // Explicitly returning authorizes following while keeping this selection
    // available for copy. A different range immediately belongs to the reader.
    acknowledged = undefined;
    const selection = doc.getSelection();
    if (selection && readingSelection(view, selection)) {
      const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
      acknowledged = { anchorNode, anchorOffset, focusNode, focusOffset };
    }
    view.scrollTop = view.scrollHeight;
    onReturn(view.scrollTop);
    view.focus({ preventScroll: true });
  };
  const end = (event: KeyboardEvent) => {
    if (
      event.key !== 'End' ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.shiftKey ||
      event.altKey ||
      event.metaKey ||
      event.target !== view ||
      view.isContentEditable ||
      doc.getSelection()?.isCollapsed === false
    )
      return;
    event.preventDefault();
    jump();
  };
  const releaseFocus = watchReturnFocus(view);
  actions.set(view, jump);
  view.addEventListener('keydown', end);
  doc.addEventListener('selectionchange', selectionChanged);
  return {
    selecting,
    unbind() {
      if (actions.get(view) === jump) actions.delete(view);
      view.removeEventListener('keydown', end);
      releaseFocus();
      doc.removeEventListener('selectionchange', selectionChanged);
      acknowledged = undefined;
    },
  };
}
