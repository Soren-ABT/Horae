import { posix } from 'node:path';
import { MAX_TEX_BYTES, type TexRevision } from '../shared/document-workbench.js';
import type { DesktopController } from './ipc-types.js';
export type TexRevisionInputs = {
  identity: string;
  name: string;
  read: (relativePath: string, signal: AbortSignal) => Promise<Buffer | null>;
};
export type RevisionCache = {
  identity: string;
  files: Map<string, Buffer | null>;
  bytes: number;
};

export function texRevisionInputs(
  ref: TexRevision,
  controller: Pick<DesktopController, 'getRevisionFile'>,
  previous?: RevisionCache | null,
): TexRevisionInputs & { cache?: RevisionCache } {
  const identity = JSON.stringify([ref.taskId, ref.revisionHash, ref.path]);
  const cache =
    previous === null
      ? undefined
      : previous?.identity === identity
        ? previous
        : { identity, files: new Map<string, Buffer | null>(), bytes: 0 };
  let checked = false;
  function remember(path: string, bytes: Buffer | null) {
    if (
      cache &&
      cache.files.size < 512 &&
      !cache.files.has(path) &&
      cache.bytes + (bytes?.length ?? 0) <= 1024 * 1024
    ) {
      cache.files.set(path, bytes);
      cache.bytes += bytes?.length ?? 0;
    }
    return bytes;
  }
  return {
    ...(cache ? { cache } : {}),
    identity,
    name: posix.basename(ref.path),
    async read(relativePath, signal) {
      signal.throwIfAborted();
      const path = posix.join(posix.dirname(ref.path), relativePath);
      // Revalidate this task's access to the immutable revision on its first read in every build.
      const cached = cache?.files.get(path);
      if (checked && cached !== undefined) return cached;
      const parts: string[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        signal.throwIfAborted();
        const page = await controller.getRevisionFile({ ...ref, path, offsetBytes: offset });
        signal.throwIfAborted();
        checked = true;
        if (page.missing) return remember(path, null);
        if (page.fileBytes > MAX_TEX_BYTES)
          throw new Error('项目修订中的 LaTeX 文件超过大小限制。');
        parts.push(page.text);
        offset = page.nextOffsetBytes;
      }
      return remember(path, Buffer.from(parts.join('')));
    },
  };
}
