import { useLayoutEffect, type RefObject } from 'react';
import { locateReadingLine, restoreReadingLine } from './reading-anchor.js';
import { createTranscriptMotion, readingSelection } from './transcript-motion.js';

const inlineTrigger =
  'summary.flow-head,summary.tool-card-head,.live-activity-trigger,.summary-toggle,.activity-inline-head,.activity-read-trigger,.command-trigger,.read-sequence-toggle';
const wrapTrigger = ':is(.code-block-wrap,.command-wrap)[aria-pressed]';

function disclosureHeight(control: HTMLElement) {
  const id = control.getAttribute('aria-controls');
  const region =
    control.tagName === 'SUMMARY' ? control.parentElement : id && document.getElementById(id);
  return region ? region.getBoundingClientRect().height : 0;
}

type Disclosure = { control: HTMLElement; height: number; top: number };

// Keep a short expansion entirely visible and expose the start of a long
// one without skipping its title. A wrap or code fold keeps its own position.
function revealTop(element: HTMLElement, opening: Disclosure, height: number, end: number) {
  const { control, top } = opening;
  const below = element.getBoundingClientRect().bottom - control.getBoundingClientRect().bottom;
  const room = Math.max(0, element.clientHeight - control.offsetHeight - 42);
  const reveal = control.matches('.live-activity-trigger')
    ? Math.min(room, height + 56)
    : control.matches(inlineTrigger)
      ? Math.min(room, height - opening.height + 12, 132)
      : 0;
  return reveal ? Math.min(end, top + Math.max(0, reveal - below)) : top;
}

function willExpand(control: HTMLElement) {
  return control.tagName === 'SUMMARY'
    ? control.parentElement instanceof HTMLDetailsElement && !control.parentElement.open
    : (control.getAttribute('aria-expanded') ?? control.getAttribute('aria-pressed')) === 'false';
}

/** Keep the tail in view through streaming, line wrapping and composer resizing.
 * Scrolling back gives the reader control until they reach the tail again. */
export function useTranscriptFollow(
  viewport: RefObject<HTMLDivElement | null>,
  following: RefObject<boolean>,
  onFollowChange: (following: boolean) => void,
  latest = true,
) {
  useLayoutEffect(() => {
    const element = viewport.current;
    const content = element?.firstElementChild;
    if (!element || !content || !latest) return;
    let lastTop = element.scrollTop;
    let viewportWidth = element.clientWidth;
    let columnWidth = content.clientWidth;
    let viewportHeight = element.clientHeight;
    let wrapFrame = 0;
    let readingFrame = 0;
    let anchor: ReturnType<typeof locateReadingLine>;
    const rememberLine = () => {
      if (readingFrame || following.current) return;
      readingFrame = requestAnimationFrame(() => {
        readingFrame = 0;
        if (!following.current && element.clientWidth === viewportWidth)
          anchor = locateReadingLine(element);
      });
    };
    let opening: Disclosure | undefined;
    const update = (follow: boolean) => {
      following.current = follow;
      if (follow) anchor = undefined;
      else {
        motion.stop();
        rememberLine();
      }
      onFollowChange(follow);
    };
    const motion = createTranscriptMotion(
      element,
      (top) => {
        lastTop = top;
      },
      () => update(false),
    );
    const onDisclosure = (event: MouseEvent) => {
      const control =
        event.target instanceof Element &&
        event.target.closest<HTMLElement>('summary, button[aria-expanded], ' + wrapTrigger);
      if (!control || control.hasAttribute('aria-haspopup')) return;
      motion.stop();
      const inline = control.matches(inlineTrigger);
      opening =
        willExpand(control) && (following.current || inline)
          ? { control, height: disclosureHeight(control), top: element.scrollTop }
          : undefined;
      if (opening && control.matches(wrapTrigger)) {
        cancelAnimationFrame(wrapFrame);
        wrapFrame = requestAnimationFrame(() => {
          if (opening?.control === control) align();
        });
      }
    };
    const align = () => {
      if (!element.clientHeight) return;
      const reflow = viewportWidth !== element.clientWidth || columnWidth !== content.clientWidth;
      const resizing = reflow || viewportHeight !== element.clientHeight;
      viewportWidth = element.clientWidth;
      columnWidth = content.clientWidth;
      viewportHeight = element.clientHeight;
      const end = element.scrollHeight - element.clientHeight;
      if (opening && !element.contains(opening.control)) opening = undefined;
      if (opening) {
        const height = disclosureHeight(opening.control);
        // A disclosure may first show a loader. Only detach when its own content grows.
        if (height > opening.height && end - opening.top > 2) {
          element.scrollTop = revealTop(element, opening, height, end);
          lastTop = element.scrollTop;
          opening = undefined;
          update(end - lastTop <= 2);
          return;
        }
        // A wrap toggle is synchronous. A later pane resize must not be
        // interpreted as the user opening the same block a second time.
        if (opening.control.matches(wrapTrigger)) opening = undefined;
        else opening.height = height;
      }
      if (!following.current) {
        // Plain appends must never replay a stale point from the previous scroll frame.
        if (!opening && reflow) restoreReadingLine(element, anchor);
        // Collapsing details can expose the end without firing a scroll event.
        // Keep the actual subscription and the jump button in sync.
        lastTop = element.scrollTop;
        update(end - lastTop <= 2);
        return;
      }
      // A selection can span the handoff to a saved reply or a composer resize.
      // Both can grow the page even after the streaming attribute disappears.
      if (end - element.scrollTop > 2 && readingSelection(element)) {
        update(false);
        return;
      }
      const live = !opening && !resizing && !!content.querySelector('article[data-streaming]');
      motion.follow(end, live);
      if (opening) opening.top = lastTop;
      onFollowChange(true);
    };
    const onScroll = () => {
      if (!element.clientHeight) return;
      const top = element.scrollTop;
      // Focus can scroll a trigger into view before click, then deliver its
      // scroll event after click but before the disclosure's resize.
      if (opening && Math.abs(top - opening.top) < 1) {
        lastTop = top;
        return;
      }
      const remaining = element.scrollHeight - element.clientHeight - top;
      if (remaining <= 2) {
        update(true);
      } else if (
        top < lastTop - 1 &&
        element.clientWidth === viewportWidth &&
        element.clientHeight === viewportHeight
      ) {
        // Chromium can clamp scrollTop between pane resizes before delivering
        // ResizeObserver. Only treat an upward move in a stable viewport as reading.
        opening = undefined;
        update(false);
      }
      lastTop = top;
      rememberLine();
    };
    const observer = new ResizeObserver(align);
    observer.observe(element);
    observer.observe(content);
    element.addEventListener('click', onDisclosure, true);
    element.addEventListener('scroll', onScroll, { passive: true });
    align();
    return () => {
      motion.stop();
      observer.disconnect();
      cancelAnimationFrame(wrapFrame);
      cancelAnimationFrame(readingFrame);
      element.removeEventListener('click', onDisclosure, true);
      element.removeEventListener('scroll', onScroll);
    };
  }, [viewport, following, onFollowChange, latest]);
}
