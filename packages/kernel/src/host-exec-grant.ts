import { realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { HoraeError } from '../../contracts/src/index.js';
import {
  HOST_EXEC_POLICY_VERSION,
  HostExecGrantSchema,
  type HostExecGrant,
} from '../../contracts/src/host-exec-grant.js';
import type { Store } from '../../storage/src/index.js';

export const HOST_EXEC_GRANT_KIND = 'host-exec-grant';

const PROTECTED_WINDOWS = ['c:\\windows', 'c:\\program files', 'c:\\program files (x86)'];

/**
 * A granted root is the only directory host commands may run in. It must be an
 * existing absolute directory, never a drive root, a system directory, or the
 * Horae data directory itself.
 */
export function validateHostRoot(dataDir: string, rootPath: string): string {
  if (!isAbsolute(rootPath))
    throw new HoraeError('HOST_EXEC_ROOT_INVALID', 'A command root must be an absolute directory');
  const candidate = resolve(rootPath);
  const stat = statSync(candidate, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory())
    throw new HoraeError('HOST_EXEC_ROOT_MISSING', 'Granted root does not exist');
  const root = realpathSync.native(candidate);
  if (root === dirname(root))
    throw new HoraeError('HOST_EXEC_ROOT_PROTECTED', 'A filesystem root cannot host commands');
  const windows = process.platform === 'win32';
  const data = realpathSync.native(dataDir);
  const rootKey = windows ? root.toLowerCase() : root;
  const dataKey = windows ? data.toLowerCase() : data;
  if (rootKey === dataKey || rootKey.startsWith(dataKey + sep))
    throw new HoraeError(
      'HOST_EXEC_ROOT_PROTECTED',
      'The Horae data directory cannot be a command root',
    );
  if (
    windows &&
    PROTECTED_WINDOWS.some((path) => rootKey === path || rootKey.startsWith(path + '\\'))
  )
    throw new HoraeError('HOST_EXEC_ROOT_PROTECTED', 'System directories cannot be command roots');
  return root;
}

export function readHostExecGrant(store: Store, taskId: string): HostExecGrant | null {
  const value = store.getRecord<unknown>(HOST_EXEC_GRANT_KIND, taskId);
  return value === undefined ? null : HostExecGrantSchema.parse(value);
}

export function writeHostExecGrant(
  store: Store,
  taskId: string,
  rootPath: string,
  authorizationVersion: number,
): HostExecGrant {
  const grant: HostExecGrant = {
    taskId,
    rootPath,
    authorizationVersion,
    state: 'ACTIVE',
    policyVersion: HOST_EXEC_POLICY_VERSION,
  };
  store.putRecord(HOST_EXEC_GRANT_KIND, taskId, grant);
  return grant;
}

export function revokeHostExecGrant(
  store: Store,
  taskId: string,
  authorizationVersion: number,
): HostExecGrant {
  const current = readHostExecGrant(store, taskId);
  if (!current) throw new HoraeError('HOST_EXEC_NOT_GRANTED', 'No host execution grant exists');
  const revoked: HostExecGrant = {
    ...current,
    state: 'REVOKED',
    authorizationVersion,
  };
  store.putRecord(HOST_EXEC_GRANT_KIND, taskId, revoked);
  return revoked;
}
