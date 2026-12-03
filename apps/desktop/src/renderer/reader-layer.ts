/** Only the visible front reader consumes Escape; retained readers keep their state. */
export function isFrontReader(element: HTMLElement | null): boolean {
  if (!element) return false;
  const readers = Array.from(
    document.querySelectorAll<HTMLElement>('.reader-dock,.library-preview'),
  ).filter((reader) => reader.getClientRects().length && !reader.closest('[inert]'));
  return readers.at(-1) === element;
}
