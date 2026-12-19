// Runs in a Chromium isolated world, both in the desktop view and in a shared tab.
function horaeClickTarget(element, frameHit, focus = false) {
  const blocked = '元素被遮挡或不在可点击区域';
  const parent = (node) =>
    node.assignedSlot || node.parentElement || node.getRootNode().host || null;
  const belongs = (hit) => {
    for (let node = hit; node; node = parent(node)) {
      if (node === element) return true;
      // An independently clickable descendant is a different target.
      if (node.matches?.('a[href],button,input,select,textarea,[role="button"],[role="link"]'))
        return false;
    }
    return false;
  };
  if (!element.isConnected) return false;
  if (frameHit && !belongs(frameHit)) return 'miss';
  const unavailable = () => {
    for (let ancestor = element; ancestor; ancestor = parent(ancestor)) {
      if (ancestor.matches(':disabled,[inert],[aria-disabled="true" i]')) return '元素已禁用';
      if (getComputedStyle(ancestor).opacity === '0') return blocked;
    }
    return null;
  };
  const reason = unavailable();
  if (reason) return reason;
  if (!frameHit)
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const root = element.getRootNode();
  const reachesTarget = (x, y) => {
    let hit = root.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!belongs(hit)) return false;
    // A shadow root alone cannot see an overlay covering its host.
    for (let boundary = root; boundary.host;) {
      const host = boundary.host;
      boundary = host.getRootNode();
      if (boundary.elementFromPoint(x, y) !== host) return false;
    }
    return element.isConnected;
  };
  for (const rect of element.getClientRects()) {
    const left = Math.max(0, rect.left),
      top = Math.max(0, rect.top);
    const width = Math.min(innerWidth, rect.right) - left;
    const height = Math.min(innerHeight, rect.bottom) - top;
    if (width <= 0 || height <= 0) continue;
    for (const fy of [0.5, 0.1, 0.9]) {
      for (const fx of [0.5, 0.1, 0.9]) {
        const x = left + width * fx,
          y = top + height * fy;
        if (!reachesTarget(x, y)) continue;
        if (focus) {
          element.focus({ preventScroll: true });
          const reason = unavailable();
          if (reason || !reachesTarget(x, y)) return reason || blocked;
        }
        element.click();
        return true;
      }
    }
  }
  return blocked;
}
