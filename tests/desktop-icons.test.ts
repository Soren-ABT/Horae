import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Icon, type IconName } from '../apps/desktop/src/renderer/icons.js';
import { kimiGlyphs } from '../apps/desktop/src/renderer/design/kimi-glyphs.js';
import { horaeGlyphs } from '../apps/desktop/src/renderer/design/horae-glyphs.js';
import { fileIcon } from '../apps/desktop/src/renderer/file-icon.js';
import { settingsGroups } from '../apps/desktop/src/renderer/settings-registry.js';
import { copyWorkspaceMessage } from '../apps/desktop/src/renderer/workspace-message-actions.js';
import { getToasts, dismissToast } from '../apps/desktop/src/renderer/ui/toast.js';
import { resourceRoles } from '../apps/desktop/src/renderer/resource-settings/resource-presentation.js';
import {
  activityIcon,
  activityGroupIcon,
} from '../apps/desktop/src/renderer/features/chat/activity-format.js';
import { findWorkspaceTools } from '../apps/desktop/src/renderer/features/chat/workspace-tools.js';
import {
  toolIcons,
  workspacePanelNames,
  describeWorkspaceTabs,
} from '../apps/desktop/src/renderer/workspace-presentation.js';

const render = (name: IconName, running = false) =>
  renderToStaticMarkup(createElement(Icon, { name, size: 16, running }));

describe('desktop icon vocabulary', () => {
  it('only confirms copying after the full message reaches the clipboard', async () => {
    const copyText = vi
      .fn()
      .mockRejectedValueOnce(new Error('blocked'))
      .mockResolvedValueOnce(undefined);
    const getArtifact = vi.fn().mockResolvedValue({ hash: 'a'.repeat(64), content: 'full text' });
    vi.stubGlobal('window', { horae: { copyText, getArtifact } });
    vi.useFakeTimers();
    try {
      const message = { excerpt: 'full', truncated: true, artifactHash: 'a'.repeat(64) };
      expect(await copyWorkspaceMessage(message)).toBe(false);
      expect(getToasts().at(-1)?.tone).toBe('error');
      expect(await copyWorkspaceMessage(message)).toBe(true);
      expect(copyText).toHaveBeenLastCalledWith({ text: 'full text' });
      expect(getToasts().at(-1)?.tone).toBe('success');
    } finally {
      for (const item of getToasts()) dismissToast(item.id);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('keeps separate symbols for adjacent choices and the same symbol across surfaces', () => {
    const settings = settingsGroups.flatMap((group) => group.entries.map((entry) => entry.icon));
    const panels = Object.values(toolIcons);
    const roles = resourceRoles.map((role) => role.icon);
    expect(new Set(roles).size).toBe(roles.length);
    expect(new Set(settings).size).toBe(settings.length);
    expect(new Set(panels).size).toBe(panels.length);
    const ids = Object.keys(workspacePanelNames) as (keyof typeof toolIcons)[];
    const tabs = describeWorkspaceTabs(ids);
    const launcher = findWorkspaceTools('').flatMap((section) => section.tools);
    for (const tool of launcher) {
      if (tool.id === 'new') expect(tool.icon).toBe('browser');
      else expect(tabs.find((tab) => tab.id === tool.id)?.icon).toBe(tool.icon);
    }
    for (const name of [...settings, ...panels, ...roles])
      expect(render(name)).toContain('currentColor');
  });

  it('keeps inline SVGs safe to repeat and labels on the controls', () => {
    const layers = { ...kimiGlyphs, ...horaeGlyphs };
    for (const name of Object.keys(layers) as (keyof typeof layers)[]) {
      const svg = render(name);
      expect(svg).toContain('aria-hidden="true"');
      expect(svg).toContain('viewBox="0 0 24 24"');
      expect(svg).not.toMatch(/\sid=|url\(#|data-running|<title/);
    }
    expect(render('writing', true)).toContain('data-running="true"');
    expect(render('writing', true)).toContain('data-part="pen"');
    expect(render('hourglass', true)).toContain('data-part="sand"');
  });

  it('distinguishes similar tools and gives a live call priority over past work', () => {
    const read = { tool: 'workspace.read', kind: 'tool', status: 'OK' } as const;
    const list = { ...read, tool: 'project.list' };
    const edit = { ...read, tool: 'workspace.edit', kind: 'file-edit' } as const;
    const remove = { ...edit, kind: 'file-delete' } as const;
    const web = { ...read, tool: 'net.search', kind: 'search' } as const;
    expect(
      [list, read, edit, remove, web, { ...read, tool: 'agent.delegate' }].map(activityIcon),
    ).toEqual(['folder', 'book-open', 'pencil', 'file-delete', 'web-search', 'agent']);
    expect(activityGroupIcon([list, read])).toBe('file-search');
    expect(activityGroupIcon([edit, remove])).toBe('diff');
    expect(activityGroupIcon([read, web])).toBe('work-tools');
    expect(
      activityGroupIcon([read, { ...web, status: 'RUNNING', pendingState: 'DISPATCHED' }]),
    ).toBe('web-search');
    expect(activityGroupIcon([read, { ...web, status: 'RUNNING', pendingState: 'QUEUED' }])).toBe(
      'work-tools',
    );
    expect(activityIcon({ ...read, tool: '__proto__' })).toBe('tools');
  });

  it.each([
    ['guide.MD', 'markdown'],
    ['data.csv', 'table'],
    ['slides.PPTX', 'slides'],
    ['main.tex', 'latex'],
    ['panel.tsx', 'code-file'],
    ['plot.jpg', 'images'],
    ['src.v2/README', 'file'],
    ['archive.pdf', 'pdf'],
    ['__proto__', 'file'],
  ])('matches %s in search, file tabs and attachments', (path, expected) => {
    expect(fileIcon(path)).toBe(expected);
    expect(fileIcon(path, 'application/pdf')).toBe('pdf');
    expect(fileIcon(path, 'image/png')).toBe('images');
  });
});
