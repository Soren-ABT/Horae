import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AttachmentComposer,
  type AttachmentDraftController,
} from '../apps/desktop/src/renderer/attachments-ui.js';

function controller(patch: Partial<AttachmentDraftController> = {}): AttachmentDraftController {
  const noop = () => {};
  return {
    entries: [],
    jobs: {},
    pending: false,
    error: '',
    storageError: '',
    pickerOpen: false,
    setPickerOpen: noop,
    selections: [],
    ready: true,
    hasItems: false,
    reason: '',
    addFiles: noop,
    addRegistered: () => true,
    retry: noop,
    prepare: noop,
    cancel: noop,
    resume: noop,
    remove: noop,
    clear: () => true,
    restore: () => true,
    hasUnsubmitted: () => false,
    consume: () => true,
    ...patch,
  };
}
describe('compact composer attachment rendering', () => {
  it('adds no element or padded row to an idle composer without attachments', () => {
    expect(
      renderToStaticMarkup(createElement(AttachmentComposer, { controller: controller() })),
    ).toBe('');
  });
  it('keeps unresolved preparation chips and their explicit retry/removal controls', () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentComposer, {
        controller: controller({
          entries: [{ requestId: 'preparing', manifestHash: null, selectedItemIds: null }],
          ready: false,
          hasItems: true,
        }),
      }),
    );
    expect(html).toContain('aria-label="草稿附件"');
    expect(html).toContain('待核对的附件');
    expect(html).toContain('移除待核对附件');
  });
  it('keeps errors visible without adding an empty file strip', () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentComposer, {
        controller: controller({ error: '附件状态核对失败', ready: false }),
      }),
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('附件状态核对失败');
    expect(html).not.toContain('class="attachment-strip"');
  });
  it('keeps the frozen submission row even when the next draft is empty and disabled', () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentComposer, {
        controller: controller(),
        disabled: true,
        frozen: [
          { requestId: 'original', manifestHash: 'a'.repeat(64), selectedItemIds: ['file'] },
        ],
      }),
    );
    expect(html).toContain('文件清单已冻结');
    expect(html).toContain('aria-label="已冻结附件"');
    expect(html).not.toContain('aria-label="草稿附件"');
  });
});
