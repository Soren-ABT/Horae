import { useLayoutEffect, type RefObject } from 'react';

function disclosureHeight(control: HTMLElement) {
  const id = control.getAttribute('aria-controls');
  const region =
    control.tagName === 'SUMMARY' ? control.parentElement : id && document.getElementById(id);
  return region ? region.getBoundingClientRect().height : 0;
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
    let opening: { control: HTMLElement; height: number; top: number } | undefined;
    const update = (follow: boolean) => {
      following.current = follow;
      onFollowChange(follow);
    };
    const onDisclosure = (event: MouseEvent) => {
      const control =
        event.target instanceof Element &&
        event.target.closest<HTMLElement>('summary, button[aria-expanded]');
      if (!control || control.hasAttribute('aria-haspopup')) return;
      const isOpening =
        control.tagName === 'SUMMARY'
          ? control.parentElement instanceof HTMLDetailsElement && !control.parentElement.open
          : control.getAttribute('aria-expanded') === 'false';
      opening =
        isOpening && following.current
          ? { control, height: disclosureHeight(control), top: element.scrollTop }
          : undefined;
    };
    const align = () => {
      if (!element.clientHeight) return;
      const end = element.scrollHeight - element.clientHeight;
      if (opening && !element.contains(opening.control)) opening = undefined;
      if (opening) {
        const height = disclosureHeight(opening.control);
        // A disclosure may first show a loader. Only detach when its own content grows.
        if (height > opening.height && end - opening.top > 2) {
          element.scrollTop = opening.top;
          lastTop = element.scrollTop;
          opening = undefined;
          update(false);
          return;
        }
        opening.height = height;
      }
      if (!following.current) {
        onFollowChange(end - element.scrollTop <= 2);
        return;
      }
      element.scrollTop = element.scrollHeight;
      lastTop = element.scrollTop;
      if (opening) opening.top = lastTop;
      onFollowChange(true);
    };
    const onScroll = () => {
      if (!element.clientHeight) return;
      const top = element.scrollTop;
      const remaining = element.scrollHeight - element.clientHeight - top;
      if (remaining <= 2) {
        if (following.current || top > lastTop) update(true);
        else onFollowChange(true);
      } else if (top < lastTop - 1) {
        opening = undefined;
        update(false);
      }
      lastTop = top;
    };
    const observer = new ResizeObserver(align);
    observer.observe(element);
    observer.observe(content);
    element.addEventListener('click', onDisclosure, true);
    element.addEventListener('scroll', onScroll, { passive: true });
    align();
    return () => {
      observer.disconnect();
      element.removeEventListener('click', onDisclosure, true);
      element.removeEventListener('scroll', onScroll);
    };
  }, [viewport, following, onFollowChange, latest]);
}
