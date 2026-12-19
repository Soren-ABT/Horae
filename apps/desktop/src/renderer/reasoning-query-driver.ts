import { t } from './i18n.js';
import { PanelReadOwner } from './panel-read-owner.js';
import type { QueryPorts } from './reasoning-query-controller.js';
import type { UserReasoningView } from '../../../../packages/contracts/src/reasoning-assist.js';
type Ports = QueryPorts & {
  api: Pick<typeof window.horae, 'getUserReasoningHistory' | 'getUserReasoningChanges'>;
  isSelected: () => boolean;
};
export function createReasoningQueryReader(ports: Ports) {
  const {
    taskId,
    offset,
    generation,
    selectedRef,
    pendingRef,
    setOffset,
    setList,
    setDetail,
    setCurrent,
    setSelectedId,
    storedPending,
    setError,
    rejectedRef,
    acknowledge,
    scope,
    api,
    isSelected,
  } = ports;
  let active = true;
  let publishedHistory: string | undefined;
  const owner = new PanelReadOwner<void>();
  const views = new Map<string, { digest: string; view: UserReasoningView }>();
  const detail = async (workUnitId: string) => {
    const prior = views.get(workUnitId);
    const next = await api.getUserReasoningChanges({
      taskId,
      workUnitId,
      ...(prior ? { knownDigest: prior.digest } : {}),
    });
    if (next.view) return { digest: next.digest, view: next.view };
    if (!prior || prior.digest !== next.digest)
      throw new Error(t('推理详情版本已变化，请重新读取。'));
    return prior;
  };
  const read = async () => {
    if (!active || !isSelected()) return;
    const version = generation.current;
    const token = scope.capture();
    try {
      const next = await api.getUserReasoningHistory({
        taskId,
        offset,
        limit: 16,
        latestPage: !selectedRef.current && !pendingRef.current,
      });
      if (!active || !isSelected() || !scope.current(token) || version !== generation.current)
        return;
      if (next.offset !== offset) setOffset(next.offset);
      const history = JSON.stringify(next);
      if (history !== publishedHistory) {
        publishedHistory = history;
        setList(next);
      }
      const id = pendingRef.current?.workUnitId ?? selectedRef.current ?? next.latestId;
      if (!id) {
        setDetail(null);
        setCurrent(null);
        if (!storedPending.error) setError('');
        return;
      }
      const selectedRequest = detail(id);
      const [selectedView, latestView] = await Promise.all([
        selectedRequest,
        next.latestId && next.latestId !== id ? detail(next.latestId) : selectedRequest,
      ]);
      if (!active || !isSelected() || !scope.current(token) || version !== generation.current)
        return;
      views.clear();
      views.set(id, selectedView);
      if (next.latestId) views.set(next.latestId, latestView);
      const result = selectedView.view;
      setDetail(result);
      setCurrent(latestView.view);
      selectedRef.current = id;
      setSelectedId(id);
      if (!storedPending.error) setError('');
      const original = pendingRef.current;
      if (original && original.workUnitId === id) await acknowledge(result, original);
    } catch (e) {
      if (active && isSelected() && scope.current(token) && version === generation.current)
        setError(
          rejectedRef.current
            ? t('这次推理未创建。请核对问题和授权后重新确认。')
            : pendingRef.current
              ? t('推理提交仍待核对；读取状态不会自动重发请求。')
              : e instanceof Error
                ? e.message
                : t('推理状态读取失败。'),
        );
    }
  };
  return {
    refresh: () =>
      owner.select(
        taskId,
        read,
        () => {},
        () => {},
      ),
    dispose: () => {
      active = false;
      owner.dispose();
    },
  };
}
