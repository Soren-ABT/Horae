import { t } from './i18n.js';
import type { UserResearchView } from '../../../../packages/contracts/src/research.js';
import { PanelReadOwner } from './panel-read-owner.js';
import { errorMessage } from './research-labels.js';

interface Ports {
  taskId: string;
  identity(): string;
  generation: { current: number };
  alive: { current: boolean };
  read(): Promise<UserResearchView>;
  loading(value: boolean): void;
  publish(value: UserResearchView): void;
  failed(message: string): void;
}
type ReadOutcome = { key: string; version: number } & (
  { ok: true; value: UserResearchView } | { ok: false; error: unknown }
);

/** Ordinary invalidations share one physical read; write/authority changes fence its result. */
export function createResearchStateReader(ports: Ports) {
  const owner = new PanelReadOwner<ReadOutcome>();
  let disposed = false,
    selectedKey: string | undefined;
  return {
    refresh() {
      if (disposed || !ports.alive.current) return Promise.resolve();
      const key = ports.identity();
      if (selectedKey !== key) {
        selectedKey = key;
        ports.loading(true);
      }
      return owner.select(
        key,
        async () => {
          const version = ports.generation.current;
          if (disposed || !ports.alive.current || key !== ports.identity())
            return { key, version, ok: false as const, error: new Error('Inactive research read') };
          try {
            const value = await ports.read();
            if (
              [value.policy, value.dossier, value.check].some(
                (item) => item && item.taskId !== ports.taskId,
              )
            )
              throw new Error(t('科研证据的任务身份不匹配，未显示结果。'));
            return { key, version, ok: true as const, value };
          } catch (error) {
            return { key, version, ok: false as const, error };
          }
        },
        (result) => {
          if (
            !ports.alive.current ||
            result.key !== ports.identity() ||
            result.version !== ports.generation.current
          )
            return;
          if (result.ok) ports.publish(result.value);
          else ports.failed(errorMessage(result.error));
          ports.loading(false);
        },
        () => {},
      );
    },
    dispose() {
      disposed = true;
      owner.dispose();
    },
  };
}
