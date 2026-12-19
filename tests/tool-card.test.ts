import { describe, expect, it } from 'vitest';
import { ACTIVITY_LIMITS } from '../packages/contracts/src/activity.js';
import { presentToolCall } from '../packages/contracts/src/tool-presentation.js';
import { TOOL_NAMES, toolDefinition } from '../packages/kernel/src/tool-registry.js';
import { presentToolCall as kernelPresentToolCall } from '../packages/kernel/src/tool-presentation.js';
import {
  projectToolCard,
  projectToolCards,
  type ToolCard,
} from '../apps/desktop/src/renderer/features/chat/tool-card.js';
import { TOOL_LABELS } from '../apps/desktop/src/renderer/features/chat/activity-format.js';
import { locale, setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';

/**
 * The proposal card and the executed row are two views of one call.
 *
 * These tests pin the ways that goes wrong: a card inventing a kind the kernel
 * would not record, a label missing for a registered tool, and an argument the
 * call does not carry turning into a plausible-looking fact.
 */

const HASH = 'a'.repeat(64);

function fact(card: ToolCard | null, label: string): string | undefined {
  return card?.facts.find((item) => item.label === label)?.value;
}

describe('the shared projection', () => {
  it('is the same function in the kernel and in contracts, not a copy', () => {
    expect(kernelPresentToolCall).toBe(presentToolCall);
  });

  it('gives every registered tool a label and the kind its definition declares', () => {
    for (const name of TOOL_NAMES) {
      expect(TOOL_LABELS[name], 'missing label for ' + name).toBeTruthy();
      const card = projectToolCard({ name, arguments: {} });
      expect(card?.kind).toBe(toolDefinition(name)!.presentation);
      expect(card?.known).toBe(true);
      expect(card?.label).toBe(TOOL_LABELS[name]);
    }
  });

  it('describes a call with the same target the activity row would show', () => {
    const calls = [
      { name: 'project.read', arguments: { path: 'src/main.ts' } },
      { name: 'workspace.search', arguments: { query: 'needle' } },
      {
        name: 'workspace.run',
        arguments: { argv: ['node', 'verify.mjs'], expectedRevisionHash: HASH },
      },
      { name: 'browser.control', arguments: { command: 'open', url: 'https://example.com/a' } },
    ];
    for (const call of calls) {
      const card = projectToolCard(call);
      const presented = presentToolCall(call);
      expect(card?.tool).toBe(presented.tool);
      expect(card?.kind).toBe(presented.kind);
      expect(card?.target).toBe(presented.target);
    }
  });
});

describe('projectToolCard', () => {
  it('shows the requested wait target in the chat instead of an opaque tab ID', () => {
    const argumentsValue = {
      command: 'wait',
      tabId: 'tab-123',
      condition: { kind: 'element', role: 'button', name: '保存', state: 'enabled' },
    };
    expect(projectToolCard({ name: 'browser.control', arguments: argumentsValue })?.target).toBe(
      '保存',
    );
  });

  it('summarises an edit batch from its own operations, not from its outcome', () => {
    const card = projectToolCard({
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: HASH,
        edits: [
          { op: 'create', path: 'new.txt', expectedHash: null, content: 'hello' },
          { op: 'replace', path: 'demo.txt', expectedHash: HASH, oldText: 'a', newText: 'b' },
        ],
      },
    });
    expect(card?.kind).toBe('file-edit');
    expect(card?.label).toBe('修改工作副本');
    expect(card?.target).toBe('new.txt, demo.txt');
    expect(fact(card, '文件')).toBe('new.txt、demo.txt');
    expect(fact(card, '操作')).toBe('新增 1 · 替换 1');
  });

  it('labels an append as a write and keeps the chunk out of the card', () => {
    const call = {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: HASH,
        edits: [{ op: 'append', path: 'draft.tex', expectedHash: HASH, content: 'private chunk' }],
      },
    };
    const card = projectToolCard(call);
    expect(card).toMatchObject({ kind: 'file-edit', risk: 'WRITE', target: 'draft.tex' });
    expect(fact(card, '操作')).toBe('追加 1');
    expect(JSON.stringify(card)).not.toContain('private chunk');
    const original = locale();
    try {
      setInterfaceLanguage('en-US');
      expect(fact(projectToolCard(call), 'Actions')).toBe('Append 1');
    } finally {
      setInterfaceLanguage(original);
    }
  });

  it('lists at most three paths but still says how many there are', () => {
    const edits = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((path) => ({
      op: 'write',
      path,
      expectedHash: HASH,
      content: 'x',
    }));
    const card = projectToolCard({
      name: 'workspace.edit',
      arguments: { expectedRevisionHash: HASH, edits },
    });
    expect(fact(card, '文件')).toBe('a.txt、b.txt、c.txt 等 4 个');
    expect(fact(card, '操作')).toBe('写入 4');
  });

  it('keeps the command and only the limits the call actually set', () => {
    const card = projectToolCard({
      name: 'workspace.run',
      arguments: { argv: ['pnpm', 'test'], expectedRevisionHash: HASH },
    });
    expect(card?.kind).toBe('command');
    expect(card?.target).toBe('pnpm test');
    expect(fact(card, '工作目录')).toBeUndefined();
    expect(fact(card, '时限')).toBeUndefined();
  });

  it('reads the tool-specific fields instead of dumping raw arguments', () => {
    const search = projectToolCard({
      name: 'project.search',
      arguments: { query: 'needle', pathPrefix: 'src', cursor: 0, limit: 20 },
    });
    expect(fact(search, '路径前缀')).toBe('src');
    expect(fact(search, '条数上限')).toBe('20');

    const read = projectToolCard({
      name: 'workspace.read',
      arguments: { path: 'a.txt', offsetBytes: 100, maxBytes: 200 },
    });
    expect(fact(read, '范围')).toBe('100–300 字节');
  });

  it('does not fabricate a target when the call has no argument to name', () => {
    const card = projectToolCard({ name: 'workspace.list', arguments: {} });
    expect(card?.target).toBeNull();
    expect(card?.label).toBe('列出工作副本');
    expect(card?.kind).toBe('tool');
  });

  it('marks a name this build does not know instead of dressing it as a tool', () => {
    const card = projectToolCard({ name: 'made.up', arguments: { path: 'x.txt' } });
    expect(card).toMatchObject({
      tool: 'made.up',
      known: false,
      label: 'made.up',
      kind: 'tool',
      target: 'x.txt',
      risk: null,
    });
    expect(card?.facts).toEqual([]);
  });

  it('clips a long target to the same budget the activity row uses', () => {
    const card = projectToolCard({
      name: 'project.read',
      arguments: { path: 'x'.repeat(ACTIVITY_LIMITS.target + 100) },
    });
    expect(card?.target?.length).toBe(ACTIVITY_LIMITS.target);
  });

  it('returns nothing for a missing call', () => {
    expect(projectToolCard(null)).toBeNull();
    expect(projectToolCard(undefined)).toBeNull();
    expect(projectToolCards({})).toEqual([]);
  });

  it('keeps a batch in dispatch order and shows every call', () => {
    const cards = projectToolCards({
      tool: { name: 'project.read', arguments: { path: 'a.txt' } },
      toolBatch: [
        { name: 'workspace.search', arguments: { query: 'q' } },
        { name: 'workspace.edit', arguments: { expectedRevisionHash: HASH, edits: [] } },
      ],
    });
    expect(cards.map((card) => card.tool)).toEqual([
      'project.read',
      'workspace.search',
      'workspace.edit',
    ]);
    expect(cards.map((card) => card.kind)).toEqual(['tool', 'search', 'file-edit']);
  });

  it('carries the risk tier the capability catalog declares', () => {
    expect(projectToolCard({ name: 'workspace.read', arguments: {} })?.risk).toBe('READ');
    expect(projectToolCard({ name: 'workspace.edit', arguments: {} })?.risk).toBe('WRITE');
    expect(projectToolCard({ name: 'workspace.run', arguments: {} })?.risk).toBe('EXECUTE');
  });
});
