import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, statSync } from 'node:fs';
import { copyFile, link, lstat, open, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import type { ReleaseManifest } from '../../contracts/src/desktop-update.js';
import { rejectLinkedFile, syncDirectory } from '../../storage/src/files.js';

export async function verifyReleaseAsset(
  file: string,
  asset: ReleaseManifest['asset'],
): Promise<void> {
  rejectLinkedFile(file);
  const stat = statSync(file);
  if (stat.size !== asset.bytes) throw new Error('RELEASE_DOWNLOAD_CHANGED');
  const digest = createHash('sha512');
  for await (const bytes of createReadStream(file)) digest.update(bytes);
  if (digest.digest('base64') !== asset.sha512) throw new Error('RELEASE_DOWNLOAD_CHANGED');
}

/** Stage on the target filesystem so an interruption cannot leave a half-written AppImage. */
export async function replaceAppImage(
  target: string,
  downloaded: string,
  asset: ReleaseManifest['asset'],
) {
  if (!isAbsolute(target) || target === downloaded) throw new Error('RELEASE_IMAGE_PATH_INVALID');
  const existing = await lstat(target);
  if (!existing.isFile() || existing.isSymbolicLink())
    throw new Error('RELEASE_IMAGE_PATH_INVALID');
  const attempt = randomUUID();
  const staged = `${target}.update-${attempt}`;
  const previous = `${target}.previous-${attempt}`;
  try {
    await copyFile(downloaded, staged, constants.COPYFILE_EXCL);
    await verifyReleaseAsset(staged, asset);
    const file = await open(staged, 'r+');
    try {
      await file.chmod((existing.mode & 0o777) | 0o100);
      await file.sync();
    } finally {
      await file.close();
    }
    await link(target, previous);
    syncDirectory(dirname(target));
    await rename(staged, target);
    syncDirectory(dirname(target));
    return previous;
  } finally {
    await unlink(staged).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
