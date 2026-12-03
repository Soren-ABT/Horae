import type { AppController } from './app.js';
type Ports = Pick<
  AppController,
  'scope' | 'setError' | 'shutdown' | 'actions' | 'refresh' | 'currentScope'
>;
export function createAppScopedAction({
  scope,
  setError,
  shutdown,
  actions,
  refresh,
  currentScope,
}: Ports): (label: string, job: () => Promise<unknown>, requestedScope?: string) => Promise<void> {
  const perform = async (label: string, job: () => Promise<unknown>, requestedScope?: string) => {
    const targetScope = requestedScope ?? scope;
    setError('');
    if (label === 'shutdown') shutdown.current = true;
    try {
      await actions.run(targetScope, label, job);
      void refresh().catch((e) => {
        if (currentScope.current === targetScope && !shutdown.current)
          setError(e instanceof Error ? e.message : '同步失败');
      });
    } catch (e) {
      if (label === 'shutdown') shutdown.current = false;
      if (currentScope.current === targetScope)
        setError(e instanceof Error ? e.message : '操作未完成。');
    }
  };
  return perform;
}
