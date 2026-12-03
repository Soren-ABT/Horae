import { lstat, opendir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HoraeError } from '../../contracts/src/index.js';
import { PROJECT_LIMITS, ProjectPathSchema } from '../../contracts/src/project.js';
import {
  MAX_WORKSPACE_WATCH_CHANGES,
  type WorkspaceFileChange,
  type WorkspaceWatchEvent,
  type WorkspaceWatchSource,
} from '../../contracts/src/workspace-watch.js';
import { projectPathExclusion } from '../../projects/src/index.js';
import type { SessionControl } from './session-commands.js';

const POLL_MS = 500;
const HEARTBEAT_MS = 10_000;
const pathKey = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);

function missing(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

async function rootIdentity(directory: string) {
  const info = await lstat(directory, { bigint: true });
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    pathKey(await realpath(directory)) !== pathKey(resolve(directory))
  )
    throw new HoraeError('WORKSPACE_WATCH_CHANGED', 'The authorized directory changed.');
  return `${info.dev}:${info.ino}`;
}

function scopeRoots(roots: WorkspaceWatchSource['roots'], path?: string) {
  if (!path) return roots.map((root) => ({ ...root, relative: '' }));
  const key = pathKey(path);
  const match = roots.find(
    ({ prefix }) => prefix && (key === pathKey(prefix) || key.startsWith(pathKey(prefix) + '/')),
  );
  return match
    ? [{ ...match, relative: path.slice(match.prefix.length + 1) }]
    : roots.filter(({ prefix }) => !prefix).map((root) => ({ ...root, relative: path }));
}

async function snapshot(
  roots: ReturnType<typeof scopeRoots>,
  identities: readonly string[],
  signal: AbortSignal,
) {
  const files = new Map<string, string>();
  let scanned = 0;
  async function visit(directory: string, name: string, ignored?: ReadonlySet<string>) {
    signal.throwIfAborted();
    if (++scanned > PROJECT_LIMITS.scannedEntries)
      throw new HoraeError('WORKSPACE_WATCH_LIMIT', 'Select a smaller workspace path.');
    if (name && (projectPathExclusion(name) || !ProjectPathSchema.safeParse(name).success)) return;
    try {
      const info = await lstat(directory, { bigint: true });
      if (info.isSymbolicLink() || pathKey(await realpath(directory)) !== pathKey(directory))
        return;
      if (info.isDirectory()) {
        for await (const item of await opendir(directory)) {
          if (!item.isSymbolicLink() && !ignored?.has(pathKey(item.name)))
            await visit(join(directory, item.name), name ? `${name}/${item.name}` : item.name);
        }
      } else if (info.isFile() && name) {
        files.set(name, `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`);
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  const aliases = new Set(roots.map(({ prefix }) => pathKey(prefix)).filter(Boolean));
  for (const [index, root] of roots.entries()) {
    if ((await rootIdentity(root.directory)) !== identities[index])
      throw new HoraeError('WORKSPACE_WATCH_CHANGED', 'The authorized directory changed.');
    const directory = resolve(root.directory, root.relative);
    // Verify the selected path's parent before lstat so a symlink cannot redirect a scoped watch.
    if (root.relative) {
      const parts = root.relative.split('/');
      let parent = resolve(root.directory);
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        try {
          await rootIdentity(parent);
        } catch (error) {
          if (!missing(error)) throw error;
          break;
        }
      }
    }
    const name = [root.prefix, root.relative].filter(Boolean).join('/');
    await visit(directory, name, name ? undefined : aliases);
    if ((await rootIdentity(root.directory)) !== identities[index])
      throw new HoraeError('WORKSPACE_WATCH_CHANGED', 'The authorized directory changed.');
  }
  return files;
}

function difference(previous: Map<string, string>, current: Map<string, string>) {
  const changes: WorkspaceFileChange[] = [];
  for (const path of [...new Set([...previous.keys(), ...current.keys()])].sort()) {
    if (previous.get(path) === current.get(path)) continue;
    changes.push({
      path,
      kind: previous.has(path) ? (current.has(path) ? 'modified' : 'removed') : 'added',
    });
    if (changes.length > MAX_WORKSPACE_WATCH_CHANGES) return null;
  }
  return changes;
}

export async function* watchWorkspace(
  control: SessionControl,
  taskId: string,
  path: string | undefined,
  signal: AbortSignal,
): AsyncGenerator<WorkspaceWatchEvent> {
  const source = (afterRevision?: string) =>
    control.request<WorkspaceWatchSource>('desktop.workspaceWatchSource', {
      taskId,
      ...(path && { path }),
      ...(afterRevision && { afterRevision }),
    });
  const original = await source();
  const roots = scopeRoots(original.roots, path);
  const identities = await Promise.all(roots.map(({ directory }) => rootIdentity(directory)));
  let previous = await snapshot(roots, identities, signal);
  function assertBinding(current: WorkspaceWatchSource) {
    if (
      current.workspaceId !== original.workspaceId ||
      current.authorizationVersion !== original.authorizationVersion ||
      JSON.stringify(current.roots) !== JSON.stringify(original.roots)
    )
      throw new HoraeError('WORKSPACE_WATCH_CHANGED', 'The workspace binding changed.');
  }
  let revisionHash = original.revisionHash;
  assertBinding(await source());
  signal.throwIfAborted();
  yield {
    type: 'workspace.ready',
    workspaceId: original.workspaceId,
    revisionHash,
    path: path ?? null,
  };
  let heartbeat = Date.now() + HEARTBEAT_MS;
  while (!signal.aborted) {
    await delay(POLL_MS, undefined, { signal });
    let current = await source(revisionHash);
    assertBinding(current);
    let changes = current.changes;
    if (roots.length) {
      const next = await snapshot(roots, identities, signal);
      current = await source();
      assertBinding(current);
      changes = difference(previous, next);
      previous = next;
    }
    signal.throwIfAborted();
    revisionHash = current.revisionHash;
    if (changes === null) yield { type: 'workspace.reset', revisionHash };
    else if (changes.length) yield { type: 'workspace.changed', revisionHash, changes };
    else if (Date.now() >= heartbeat) {
      heartbeat = Date.now() + HEARTBEAT_MS;
      yield { type: 'stream.heartbeat' };
    }
  }
}
