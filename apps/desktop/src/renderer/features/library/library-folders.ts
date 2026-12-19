import { useEffect, useEffectEvent, useState } from 'react';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import { paperFolderId } from '../../../../../../packages/contracts/src/knowledge-library.js';

type Folder = { id: string; label: string };
export function chooseLibraryFolder(folder: Folder | null) {
  window.dispatchEvent(new CustomEvent('horae-library-folder', { detail: folder }));
}
export function useLibraryFolder(onChoose?: () => void) {
  const [folder, setFolder] = useState<Folder | null>(null);
  const reset = useEffectEvent(() => onChoose?.());
  useEffect(() => {
    const choose = (event: Event) => {
      setFolder((event as CustomEvent<Folder | null>).detail);
      reset();
    };
    window.addEventListener('horae-library-folder', choose);
    return () => window.removeEventListener('horae-library-folder', choose);
  }, []);
  return [folder, setFolder] as const;
}
export async function readLibraryDirectory(signal: AbortSignal) {
  const folders = new Map<string, KnowledgeSummary>();
  const versions: string[][] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    signal.throwIfAborted();
    const page = await window.horae.listKnowledgeCollections({ offset, limit: 100 });
    for (const item of page.collections) {
      versions.push([item.id, item.generationHash]);
      const id = paperFolderId(item.id) ?? item.id;
      const previous = folders.get(id);
      folders.set(id, {
        ...item,
        id,
        documentCount: (previous?.documentCount ?? 0) + item.documentCount,
      });
    }
    offset = page.nextOffset;
  }
  return { folders: [...folders.values()], version: JSON.stringify(versions) };
}
