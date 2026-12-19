// Both desktop and the extension serialize this function into an isolated world.
// Keep it self-contained and return observations, never the contents of a form.
export function observeCondition(expectedOrigin, condition) {
  if (location.origin !== expectedOrigin) throw Error('页面来源已改变');
  const documentId = String(performance.timeOrigin);
  const url = location.href;
  const result = (matched, detail) => ({ matched, detail, documentId, url });
  if (condition.kind === 'url') {
    const target = new URL(condition.url);
    const matched =
      location.origin === target.origin &&
      (condition.match === 'exact' ? url === target.href : url.startsWith(target.href));
    return result(matched, '当前网址 ' + url.slice(0, 512));
  }
  if (!document.body) return result(false, '页面正文尚未加载');
  const textQuery = condition.kind === 'text';
  const negative = condition.state === 'absent' || condition.state === 'hidden';
  const privateText = 'textarea,select,[contenteditable]:not([contenteditable="false"])';
  const roleSelectors = {
    button: 'button,input[type="button"],input[type="submit"],input[type="reset"]',
    link: 'a[href],area[href]',
    textbox:
      'textarea,input:not([type]),input[type="text"],input[type="url"],input[type="email"],input[type="tel"]',
    searchbox: 'input[type="search"]',
    combobox: 'select:not([multiple]),input[list]',
    checkbox: 'input[type="checkbox"]',
    radio: 'input[type="radio"]',
    switch: '[role="switch"]',
    tab: '[role="tab"]',
  };
  function visible(element) {
    return (
      element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
      element.getClientRects().length > 0
    );
  }
  function matchesControl(el) {
    const role = el.getAttribute('role')?.trim().split(/\s+/)[0];
    if (role ? role !== condition.role : !el.matches(roleSelectors[condition.role])) return false;
    if (!role && el.matches('input[list]') && condition.role !== 'combobox') return false;
    if (!visible(el)) return false;
    if (condition.state === 'enabled') {
      for (
        let owner = el;
        owner;
        owner = owner.assignedSlot || owner.parentElement || owner.getRootNode().host
      ) {
        if (owner.matches(':disabled,[inert],[aria-disabled="true" i]')) return false;
      }
    }
    if (condition.name) {
      const ids = el.getAttribute('aria-labelledby')?.trim().split(/\s+/) ?? [];
      const label =
        ids
          .map((id) => el.getRootNode().getElementById?.(id)?.textContent ?? '')
          .join(' ')
          .trim() ||
        el.getAttribute('aria-label') ||
        Array.from(el.labels ?? [], (node) => node.innerText).join(' ') ||
        (el.matches('input[type="button"],input[type="submit"],input[type="reset"]')
          ? el.value
          : '') ||
        (el.matches('button,a,[role="button"],[role="tab"]') ? el.innerText : '') ||
        el.getAttribute('title') ||
        el.getAttribute('placeholder') ||
        '';
      if (label.replace(/\s+/g, ' ').trim() !== condition.name) return false;
    }
    return true;
  }
  const sought = textQuery ? condition.text.replace(/\s+/g, ' ') : '';
  let tail = '',
    chars = 0,
    scanned = 0,
    truncated = false,
    found = false;
  // Walk the top document, including open shadow roots. Concatenate inline spans within a
  // text block so that markup inside a word does not hide it from a wait.
  function visit(node, depth) {
    if (found || truncated) return;
    if (++scanned > 12000 || depth > 256) {
      truncated = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      if (!textQuery) return;
      const parent = node.parentElement ?? node.getRootNode().host;
      if (!parent || getComputedStyle(parent).visibility !== 'visible') return;
      const value = node.nodeValue ?? '';
      const part = value.slice(0, 24000 - chars);
      chars += part.length;
      const joined = (tail + part).replace(/\s+/g, ' ');
      found = joined.includes(sought);
      tail = joined.slice(-sought.length);
      if (part.length < value.length) truncated = true;
      return;
    }
    if (
      !(node instanceof Element) ||
      node.matches('[hidden],[aria-hidden="true"],script,style,noscript,template')
    )
      return;
    const style = getComputedStyle(node);
    const display = style.display;
    if (display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return;
    if (!textQuery && matchesControl(node)) {
      found = true;
      return;
    }
    if (textQuery && node.matches(privateText)) return;
    const boundary = textQuery && !['inline', 'contents'].includes(display);
    if (boundary || node.localName === 'br') tail = '';
    const assigned = node instanceof HTMLSlotElement ? node.assignedNodes() : [];
    if (node instanceof HTMLDetailsElement && !node.open) {
      const summary = node.querySelector(':scope > summary');
      if (summary) visit(summary, depth + 1);
    } else if (assigned.length) {
      for (const child of assigned) {
        if (found || truncated) break;
        visit(child, depth + 1);
      }
    } else {
      const children = node.shadowRoot ?? node;
      for (
        let child = children.firstChild;
        child && !found && !truncated;
        child = child.nextSibling
      )
        visit(child, depth + 1);
    }
    if (boundary) tail = '';
  }
  visit(document.body, 0);
  const complete = !truncated && document.readyState !== 'loading';
  const observed = found
    ? '已找到'
    : truncated
      ? '扫描达到上限'
      : complete
        ? '未找到'
        : '页面仍在加载';
  return result(negative ? !found && complete : found, observed);
}
