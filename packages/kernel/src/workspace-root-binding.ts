import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/** An approved canonical path may not silently redirect to a different directory later. */
export function approvedWorkspaceRoot(root: string): string {
  const info = lstatSync(root),
    real = realpathSync.native(root),
    absolute = resolve(root);
  const key = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
  if (!info.isDirectory() || info.isSymbolicLink() || key(real) !== key(absolute))
    throw new Error('WORKSPACE_PUBLICATION_ROOT_CHANGED');
  return real;
}
