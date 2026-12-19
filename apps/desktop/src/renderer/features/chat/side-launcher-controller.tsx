import { t } from '../../i18n.js';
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
import { type ToolId } from './workspace-tools.js';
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
  const closePage = () => {
    setAddress('');
    void command('CLOSE');
  };
  const choose = (id: ToolId) => {
    if (id === 'new') return onNewPage();
    if (
      id === 'run' ||
      id === 'files' ||
      id === 'models' ||
      id === 'agents' ||
      id === 'reasoning' ||
      id === 'context' ||
      id === 'evidence' ||
      id === 'learning'
    )
      return onLegacy(id);
    onTool(id);
  };
  const openUrl = (event: FormEvent) => {
    event.preventDefault();
    const value = address.trim();
    if (!value) return;
    const url = sideBrowserUrl(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : 'https://' + value);
    if (!url) return setBrowserError(t('请输入有效的 HTTP 或 HTTPS 网址。'));
    void navigate(url);
  };
  const openExternal = () => {
    if (!page) return;
    void window.horae
      .browserPage({ action: 'link', url: page.url, system: true })
      .catch((error: unknown) =>
        toast({
          title: t('无法打开网页'),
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
    choose,
    openUrl,
  };
}
