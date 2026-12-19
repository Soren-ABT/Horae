import { useEffect, useState } from 'react';
import { z } from 'zod';
import { ProjectPathSchema } from '../../../../packages/contracts/src/project.js';
import {
  fileTabForChange,
  workspaceTabId,
  type WorkspaceFileTab,
} from './workspace-presentation.js';

export type RecentWorkspaceFile = { file: WorkspaceFileTab; openedAt: number };
const limit = 24;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const saved = z
  .array(
    z.object({
      file: z.object({
        path: ProjectPathSchema,
        revisionHash: hash,
        parentRevisionHash: hash.nullable(),
        revisionCount: z.number().int().positive().optional(),
        sequence: z.number().int().nonnegative().optional(),
      }),
      openedAt: z.number().int().nonnegative().max(8.64e15),
    }),
  )
  .max(limit);

function readHistory(key: string): RecentWorkspaceFile[] {
  try {
    const files = saved.parse(JSON.parse(sessionStorage.getItem(key) ?? '[]'));
    return files.map(({ file, openedAt }) => ({
      file: fileTabForChange(file.path, {
        revisionHash: file.revisionHash,
        parentRevisionHash: file.parentRevisionHash,
        ...(file.revisionCount ? { revisionCount: file.revisionCount } : {}),
        ...(file.sequence !== undefined ? { sequence: file.sequence } : {}),
      }),
      openedAt,
    }));
  } catch {
    return [];
  }
}

export function useRecentWorkspaceFiles(scope: string) {
  const key = 'horae.workspace-recent-files.v1.' + scope;
  const [history, setHistory] = useState(() => ({ key, files: readHistory(key) }));
  if (history.key !== key) setHistory({ key, files: readHistory(key) });
  useEffect(() => {
    if (history.key !== key || !history.files.length) return;
    try {
      sessionStorage.setItem(key, JSON.stringify(history.files));
    } catch {
      // The open conversation can still use its in-memory history.
    }
  }, [history, key]);
  const rememberFile = (file: WorkspaceFileTab) => {
    const id = workspaceTabId(file);
    const entry = { file, openedAt: Date.now() };
    setHistory((old) => ({
      key,
      files: [entry, ...old.files.filter((item) => workspaceTabId(item.file) !== id)].slice(
        0,
        limit,
      ),
    }));
  };
  return { recentFiles: history.key === key ? history.files : [], rememberFile };
}
