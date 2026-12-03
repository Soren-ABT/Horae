import {
  QueryNavigationIndexInputSchema,
  type NavigationIndexPage,
} from '../../contracts/src/navigation-query.js';
import type { SessionListPage } from '../../contracts/src/session-api.js';
import { HttpFailure, cursor } from './control-http.js';
import type { SessionControl } from './session-commands.js';

export function checkQuery(url: URL, allowed: readonly string[]): void {
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (seen.has(key) || !allowed.includes(key))
      throw new HttpFailure(400, 'INVALID_REQUEST', 'Unknown or repeated query parameter.');
    seen.add(key);
  }
}

export async function sessionDirectory(
  control: SessionControl,
  url: URL,
): Promise<SessionListPage> {
  checkQuery(url, ['query', 'archived', 'projectId', 'limit', 'cursor']);
  const params = url.searchParams;
  const token = params.get('cursor');
  const match = token === null ? null : /^([12])\.(0|[1-9]\d{0,15})\.([a-f0-9]{64})$/u.exec(token);
  if (token !== null && (!match || match[0] !== token || !Number.isSafeInteger(Number(match[2]))))
    throw new HttpFailure(400, 'INVALID_CURSOR', 'Invalid session directory cursor.');
  const input = QueryNavigationIndexInputSchema.parse({
    realm: 'conversations',
    cursorVersion: 2,
    ...(match && {
      cursor: {
        ...(match[1] === '2' && { version: 2 }),
        offset: Number(match[2]),
        catalogHash: match[3],
      },
    }),
    ...(params.has('query') && { query: params.get('query') }),
    ...(params.has('archived') && { archived: params.get('archived') }),
    ...(params.has('projectId') && { projectId: params.get('projectId') || null }),
    ...(params.has('limit') && { limit: cursor(url, 'limit') }),
  });
  const page = await control.request<NavigationIndexPage>('desktop.queryNavigationIndex', input);
  if (page.realm !== 'conversations')
    throw new HttpFailure(502, 'INVALID_RESPONSE', 'The controller returned another directory.');
  const next = page.nextCursor;
  return {
    sessions: page.items.map(({ taskId, kind: _kind, ...item }) => ({ id: taskId, ...item })),
    total: page.total,
    nextCursor: next ? [next.version ?? 1, next.offset, next.catalogHash].join('.') : null,
  };
}
