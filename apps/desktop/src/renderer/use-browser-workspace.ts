import { t } from './i18n.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BrowserWorkspaceInput,
  BrowserWorkspaceView,
} from '../../../../packages/contracts/src/browser-workspace.js';
import { toast } from './ui/toast.js';
export function browserProfileLabel({ id, name }: { id: string; name: string }) {
  return id === 'work' && name === '默认工作身份' ? t('默认工作身份') : name;
}
export function useBrowserWorkspace(profile?: string) {
  const [view, setView] = useState<BrowserWorkspaceView | null>(null),
    [error, setError] = useState('');
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++version.current;
    try {
      const data = await window.horae.browserWorkspace({
        action: 'read',
        ...(profile ? { profile } : {}),
      });
      if (request === version.current) {
        setView(data);
        setError('');
      }
    } catch (e) {
      if (request === version.current) setError(String(e));
    }
  }, [profile]);
  useEffect(() => {
    void refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = window.horae.onEvent((e) => {
      if (e.type === 'browser.changed') {
        clearTimeout(timer);
        timer = setTimeout(() => void refresh(), 75);
      }
    });
    return () => {
      version.current++;
      clearTimeout(timer);
      off();
    };
  }, [refresh]);
  const act = useCallback(
    async (c: BrowserWorkspaceInput) => {
      try {
        await window.horae.browserWorkspace(c);
        await refresh();
        return true;
      } catch (e) {
        setError(String(e));
        return false;
      }
    },
    [refresh],
  );
  return { view, error, act, refresh };
}
export async function openBrowserLink(url: string, system = false) {
  try {
    const reply = await window.horae.browserPage({ action: 'link', url, system });
    if (!reply.url) return;
    const event = new CustomEvent('horae-open-browser', { detail: reply.url, cancelable: true });
    if (window.dispatchEvent(event))
      await window.horae.browserPage({ action: 'link', url, standalone: true });
  } catch (e) {
    toast({ title: '无法打开网页', description: String(e), tone: 'error' });
  }
}
