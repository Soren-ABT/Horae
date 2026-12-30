import { t } from '../../i18n.js';

export type Landmark = {
  node: HTMLElement;
  kind: 'question' | 'work' | 'warning' | 'answer' | 'heading' | 'table' | 'code' | 'change';
  label: string;
};

function caption(node: Element | null) {
  return node?.textContent?.slice(0, 160).replace(/\s+/gu, ' ').trim() ?? '';
}

const heading = 'h1,h2,h3,h4,h5,h6';
const blocks = ':scope > :is(' + heading + ', .code-block, .chat-table-frame)';

function indexAnswer(body: HTMLElement, result: Landmark[]) {
  const first = body.firstElementChild;
  if (!first?.matches(heading + ',.code-block,.chat-table-frame')) {
    const intro = first?.matches('p') ? caption(first) : '';
    result.push({ node: body, kind: 'answer', label: intro || t('本轮回复') });
  }
  for (const node of body.querySelectorAll<HTMLElement>(blocks)) {
    if (node.matches(heading)) {
      const label = caption(node);
      if (label) result.push({ node, kind: 'heading', label });
    } else if (node.matches('.code-block')) {
      const language = caption(node.querySelector('.code-block-language'));
      result.push({ node, kind: 'code', label: language || t('代码') });
    } else {
      const columns = Array.from(
        node.querySelectorAll(':scope > .chat-table-scroll > table > thead th'),
      )
        .slice(0, 4)
        .map(caption)
        .filter(Boolean);
      result.push({ node, kind: 'table', label: columns.join(' · ') || t('表格') });
    }
  }
}

// Index only the visible transcript page. No tool payload, collapsed summary,
// transcript menu, attachment preview or off-page message enters the outline.
export function outlineOf(column: Element) {
  const result: Landmark[] = [];
  for (const node of column.querySelectorAll(
    ':scope > :not(.read-sequence), :scope > .read-sequence > .read-sequence-toggle[aria-expanded=false], :scope > .read-sequence > .read-sequence-body:not([hidden]) > .flow-burst',
  )) {
    if (!(node instanceof HTMLElement) || !node.getClientRects().length) continue;
    if (node.matches('.chat-message')) {
      const body = node.querySelector<HTMLElement>(':scope > .chat-content');
      if (node.classList.contains('from-user')) {
        result.push({
          node,
          kind: 'question',
          label: caption(body?.firstElementChild ?? body) || t('提问'),
        });
      } else if (body && body.getClientRects().length) indexAnswer(body, result);
    } else if (node.matches('.read-sequence-toggle')) {
      result.push({
        node,
        kind: 'work',
        label: caption(node.querySelector('span')) || t('工具过程'),
      });
    } else if (node.matches('.flow-burst')) {
      const narration = node.previousElementSibling;
      const title = caption(node.querySelector(':scope > summary .flow-summary'));
      const hasNote =
        narration instanceof HTMLElement &&
        narration.matches('.flow-narration') &&
        narration.offsetHeight;
      const problem = node.dataset.tone === 'attention';
      result.push({
        node: hasNote && !problem ? narration : node,
        kind: problem ? 'warning' : 'work',
        label: (hasNote && !problem && caption(narration)) || title || t('工具过程'),
      });
    } else if (node.matches('.change-inline')) {
      result.push({
        node,
        kind: 'change',
        label: caption(node.querySelector('.change-inline-head')) || t('文件更改'),
      });
    }
  }
  return result;
}

/** A jump and its active marker share one reading line. Nearby headings and
 * tables must not immediately steal the marker of the block just selected. */
export function outlineInset(height: number) {
  return Math.min(34, height * 0.1);
}

export function currentLandmark(view: HTMLElement, items: Landmark[]) {
  if (view.scrollHeight - view.clientHeight - view.scrollTop <= 2) return items.length - 1;
  const line =
    view.getBoundingClientRect().top +
    (outlineInset(view.clientHeight) + 1) * (view.currentCSSZoom || 1);
  let left = 0,
    right = items.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (items[mid]!.node.getBoundingClientRect().top <= line) left = mid + 1;
    else right = mid;
  }
  return Math.max(0, left - 1);
}

export function markerWindow(total: number, index: number, capacity: number) {
  const size = Math.min(total, Math.max(1, capacity));
  return Math.max(0, Math.min(index - Math.floor(size / 2), total - size));
}
