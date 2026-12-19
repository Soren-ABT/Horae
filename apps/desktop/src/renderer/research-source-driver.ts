import { t } from './i18n.js';
import type { Dispatch, SetStateAction } from 'react';
import type { UserResearchSourcesPage } from '../../../../packages/contracts/src/research-source-query.js';
import { PanelReadOwner } from './panel-read-owner.js';
import { errorMessage } from './research-labels.js';

type Cursor = NonNullable<UserResearchSourcesPage['nextCursor']>;
interface Ports {
  taskId: string;
  identity(): string;
  query(): string;
  generation: { current: number };
  alive: { current: boolean };
  roster(): UserResearchSourcesPage | null;
  read(input: {
    taskId: string;
    query: string;
    limit: number;
    cursor?: Cursor;
  }): Promise<UserResearchSourcesPage>;
  publish: Dispatch<SetStateAction<UserResearchSourcesPage | null>>;
  loading(value: boolean): void;
  failed(message: string): void;
}
type Outcome = { key: string; version: number; cursor: Cursor | undefined } & (
  { ok: true; page: UserResearchSourcesPage } | { ok: false; error: unknown }
);

/** One source-catalog read at a time, including invalidations during pagination. */
export function createResearchSourceReader(ports: Ports) {
  const owner = new PanelReadOwner<Outcome>();
  let queued: { cursor: Cursor | undefined; foreground: boolean } | undefined,
    disposed = false,
    lifetime = 0;
  const request = (cursor: Cursor | undefined, foreground: boolean) => {
    if (disposed || !ports.alive.current) return Promise.resolve();
    if (cursor && cursor !== ports.roster()?.nextCursor) return Promise.resolve();
    if (foreground) ports.loading(true);
    if (foreground || !queued) queued = { cursor, foreground };
    const key = ports.identity(),
      query = ports.query(),
      selectedLifetime = lifetime;
    return owner.select(
      key,
      async () => {
        const selected = queued ?? { cursor: undefined, foreground: false };
        const cursor = selected.cursor,
          previous = ports.roster(),
          version = ports.generation.current;
        queued = undefined;
        if (
          disposed ||
          selectedLifetime !== lifetime ||
          !ports.alive.current ||
          key !== ports.identity()
        )
          return {
            key,
            version,
            cursor,
            ok: false as const,
            error: new Error('Inactive source read'),
          };
        if (selected.foreground) ports.loading(true);
        try {
          const page = await ports.read({
            taskId: ports.taskId,
            query,
            limit: 20,
            ...(cursor ? { cursor } : {}),
          });
          if (cursor && page.catalogHash !== previous?.catalogHash)
            throw new Error(t('读取来源列表已变化，请重新载入。'));
          return { key, version, cursor, ok: true as const, page };
        } catch (error) {
          return { key, version, cursor, ok: false as const, error };
        }
      },
      (result) => {
        if (
          !ports.alive.current ||
          result.key !== ports.identity() ||
          result.version !== ports.generation.current
        )
          return;
        if (result.ok)
          ports.publish((old) => ({
            ...result.page,
            items: result.cursor && old ? [...old.items, ...result.page.items] : result.page.items,
          }));
        else {
          ports.publish(null);
          ports.failed(errorMessage(result.error));
        }
        ports.loading(false);
      },
      () => {},
    );
  };
  return {
    load: (cursor?: Cursor) => request(cursor, true),
    invalidate: () => request(undefined, false),
    clear() {
      lifetime++;
      owner.clear();
      queued = undefined;
    },
    dispose() {
      lifetime++;
      disposed = true;
      owner.dispose();
    },
  };
}
