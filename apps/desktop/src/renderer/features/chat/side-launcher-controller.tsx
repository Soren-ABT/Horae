import { toast } from '../../ui/toast.js';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { sideBrowserUrl } from '../../../../../../packages/contracts/src/side-browser.js';
import { type IconName } from '../../icons.js';
import { type SideTab } from './side-panel-types.js';
import { useSideBrowser } from './use-side-browser.js';
export type SideLauncherProps = {
  recent: ReactNode;
  task: UserTaskView;
  pageId: string;
  onNewPage: () => void;
  onPageChange: (page: { pageId: string; url: string; title: string }) => void;
  onTool: (tab: SideTab) => void;
  onLegacy: (tab: string) => void;
};
export function useSideLauncherController({
  recent,
  task,
  pageId,
  onNewPage,
  onPageChange,
  onTool,
  onLegacy,
}: SideLauncherProps) {
  const [more, setMore] = useState(false);
  const [address, setAddress] = useState('');
  const [editing, setEditing] = useState(false);
  const addressInput = useRef<HTMLInputElement>(null);
  const syncedUrl = useRef<string | null>(null);
  const firstOpen = useRef(true);
  useLayoutEffect(() => {
    if (firstOpen.current) addressInput.current?.focus({ preventScroll: true });
    firstOpen.current = false;
  }, []);
  const { page, command, navigate, setViewport, browserError, setBrowserError } =
    useSideBrowser(pageId);
  useEffect(() => {
    onPageChange({ pageId, url: page?.url ?? '', title: page?.title ?? '' });
  }, [onPageChange, pageId, page?.url, page?.title]);
  useEffect(() => {
    if (page?.url && page.url !== syncedUrl.current) setAddress(page.url);
    syncedUrl.current = page?.url ?? null;
  }, [page?.url]);
  const tools: Array<{
    id: 'explorer' | 'terminal' | 'chat' | 'new';
    icon: IconName;
    title: string;
    shortcut?: string;
  }> = [
    { id: 'explorer', icon: 'folder', title: '文件', shortcut: 'Ctrl+P' },
    { id: 'chat', icon: 'side-chat', title: '侧边聊天', shortcut: 'Ctrl+Alt+S' },
    { id: 'terminal', icon: 'terminal', title: '终端', shortcut: 'Ctrl+`' },
    { id: 'new', icon: 'globe', title: '新建页面' },
  ];
  const legacy: Array<{ id: string; icon: IconName; title: string }> = [
    { id: 'subagents', icon: 'cluster', title: '子智能体' },
    { id: 'plan', icon: 'lamp', title: '计划' },
    { id: 'sources', icon: 'link', title: '来源' },
    { id: 'files', icon: 'folder', title: '文件与修改' },
    { id: 'run', icon: 'activity', title: '运行记录' },
    { id: 'evidence', icon: 'shield', title: '证据与验收' },
    { id: 'models', icon: 'settings', title: '模型与协作' },
    { id: 'agents', icon: 'cluster', title: 'Agent 集群' },
    { id: 'reasoning', icon: 'reasoning', title: '深入推理' },
    { id: 'learning', icon: 'settings', title: '经验与策略' },
    { id: 'context', icon: 'paperclip', title: '上下文与权限' },
  ];
  const closePage = () => {
    setAddress('');
    void command('CLOSE');
  };
  const choose = (id: (typeof tools)[number]['id']) => {
    if (id === 'new') return onNewPage();
    onTool(id === 'chat' ? 'sidechat' : id);
  };
  const openUrl = (event: FormEvent) => {
    event.preventDefault();
    const value = address.trim();
    if (!value) return;
    const url = sideBrowserUrl(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : 'https://' + value);
    if (!url) return setBrowserError('请输入有效的 HTTP 或 HTTPS 网址。');
    void navigate(url);
  };
  const openExternal = () => {
    if (!page) return;
    void window.horae
      .browserPage({ action: 'link', url: page.url, system: true })
      .catch((error: unknown) =>
        toast({
          title: '无法打开网页',
          description: error instanceof Error ? error.message : String(error),
          tone: 'error',
        }),
      );
  };
  return {
    recent,
    pageId,
    openExternal,
    task,
    onTool,
    onLegacy,
    more,
    setMore,
    address:
      !editing && page && !page.fullAddress && address === page.url
        ? new URL(page.url).origin
        : address,
    setEditing,
    addressInput,
    setAddress,
    page,
    command,
    setViewport,
    closePage,
    browserError,
    tools,
    legacy,
    choose,
    openUrl,
  };
}
