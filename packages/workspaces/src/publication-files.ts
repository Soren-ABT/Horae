import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { PROJECT_LIMITS, ProjectPathSchema } from '../../contracts/src/project.js';
import { WORKSPACE_LIMITS } from '../../contracts/src/workspace.js';
import { syncDirectory } from '../../storage/src/files.js';
import {
  publicationHash,
  type PublicationFile,
  type PublicationInputFile,
  type PublicationJournal,
} from './publication-types.js';

export function publicationRoot(root: string): string {
  const canonical = realpathSync.native(root);
  if (!lstatSync(canonical).isDirectory()) throw new Error('PUBLICATION_ROOT_MISSING');
  return canonical;
}
export function publicationTarget(root: string, path: string): string {
  ProjectPathSchema.parse(path);
  if (publicationRoot(root) !== root) throw new Error('PUBLICATION_ROOT_CHANGED');
  const target = resolve(root, path),
    rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('PUBLICATION_PATH_ESCAPE');
  let current = root;
  for (const part of rel.split(sep)) {
    current = resolve(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error('PUBLICATION_LINKED_PATH');
    if (current !== target && !info.isDirectory()) throw new Error('PUBLICATION_INVALID_PARENT');
  }
  return target;
}
export function currentPublicationImage(root: string, path: string): Buffer | null {
  const target = publicationTarget(root, path);
  let info;
  try {
    info = lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.size > PROJECT_LIMITS.fileBytes)
    throw new Error('PUBLICATION_INVALID_FILE');
  return readFileSync(target);
}
export function preparePublicationFiles(input: readonly PublicationInputFile[]): {
  files: PublicationFile[];
  createdDirectories: string[];
} {
  if (!input.length || input.length > WORKSPACE_LIMITS.revisionPaths)
    throw new Error('PUBLICATION_FILE_LIMIT');
  const seen = new Set<string>(),
    directories = new Set<string>();
  const files = input.map((file) => {
    const root = publicationRoot(file.root),
      target = publicationTarget(root, file.path);
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (seen.has(key)) throw new Error('PUBLICATION_DUPLICATE_TARGET');
    seen.add(key);
    const before = currentPublicationImage(root, file.path),
      after = file.afterBytes;
    if (
      (before === null ? null : publicationHash(before)) !== file.beforeHash ||
      (after === null ? null : publicationHash(after)) !== file.afterHash ||
      file.beforeHash === file.afterHash ||
      (after !== null && after.length > PROJECT_LIMITS.fileBytes)
    )
      throw new Error('WORKSPACE_DISK_CONFLICT');
    if (file.beforeBytes !== undefined && !same(before, file.beforeBytes))
      throw new Error('PUBLICATION_BEFORE_IMAGE_MISMATCH');
    let parent = dirname(target);
    while (parent !== root && !existsSync(parent)) {
      directories.add(parent);
      parent = dirname(parent);
    }
    return {
      root,
      path: file.path,
      beforeHash: file.beforeHash,
      afterHash: file.afterHash,
      before: before?.toString('base64') ?? null,
      after: after?.toString('base64') ?? null,
    };
  });
  return { files, createdDirectories: [...directories].sort((a, b) => b.length - a.length) };
}
function same(a: Buffer | null, b: Buffer | null): boolean {
  return a === null || b === null ? a === b : a.equals(b);
}
function imageHash(file: PublicationFile): string | null {
  const bytes = currentPublicationImage(file.root, file.path);
  return bytes === null ? null : publicationHash(bytes);
}
function tempPath(journal: PublicationJournal, index: number, accepted: boolean): string {
  const file = journal.files[index]!;
  return (
    publicationTarget(file.root, file.path) +
    '.horae-' +
    journal.id +
    (accepted ? '-after.tmp' : '-before.tmp')
  );
}
/** A fresh intent must not adopt or delete a pre-existing file in its staging namespace. */
export function assertPublicationTempsAbsent(journal: PublicationJournal): void {
  for (let index = 0; index < journal.files.length; index++)
    for (const accepted of [true, false]) {
      try {
        lstatSync(tempPath(journal, index, accepted));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      throw new Error('PUBLICATION_TEMP_CONFLICT');
    }
}
function removeTemp(path: string): void {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('PUBLICATION_TEMP_CONFLICT');
  unlinkSync(path);
  syncDirectory(dirname(path));
}
function publishImage(journal: PublicationJournal, index: number, accepted: boolean): void {
  const file = journal.files[index]!,
    expected = accepted ? file.afterHash : file.beforeHash;
  const current = imageHash(file);
  if (current === expected) return;
  if (current !== file.beforeHash && current !== file.afterHash)
    throw new Error('PUBLICATION_EXTERNAL_DRIFT');
  const target = publicationTarget(file.root, file.path),
    image = accepted ? file.after : file.before;
  if (image === null) {
    unlinkSync(target);
    syncDirectory(dirname(target));
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  // Recheck the freshly created parent chain before opening the owned staging name.
  publicationTarget(file.root, file.path);
  const temp = tempPath(journal, index, accepted);
  removeTemp(temp);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, Buffer.from(image, 'base64'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (imageHash(file) !== current) throw new Error('PUBLICATION_EXTERNAL_DRIFT');
  renameSync(temp, target);
  syncDirectory(dirname(target));
}
/** Validate the complete set before changing any file; each write is checked again. */
export function convergePublication(journal: PublicationJournal, accepted: boolean): void {
  for (const file of journal.files) {
    const current = imageHash(file);
    if (current !== file.beforeHash && current !== file.afterHash)
      throw new Error('PUBLICATION_EXTERNAL_DRIFT');
  }
  for (let index = 0; index < journal.files.length; index++) publishImage(journal, index, accepted);
}
export function cleanupPublicationFiles(journal: PublicationJournal, accepted: boolean): void {
  for (let index = 0; index < journal.files.length; index++) {
    removeTemp(tempPath(journal, index, true));
    removeTemp(tempPath(journal, index, false));
  }
  if (!accepted)
    for (const directory of journal.createdDirectories) {
      // Only remove empty directories from the recorded creation set, never recursively.
      const owner = journal.files.find((file) =>
        publicationTarget(file.root, file.path).startsWith(directory + sep),
      );
      if (!owner || !directory.startsWith(owner.root + sep))
        throw new Error('PUBLICATION_INVALID_DIRECTORY');
      publicationTarget(owner.root, relative(owner.root, directory).split(sep).join('/'));
      if (!existsSync(directory)) continue;
      if (lstatSync(directory).isSymbolicLink()) throw new Error('PUBLICATION_LINKED_PATH');
      try {
        rmdirSync(directory);
        syncDirectory(dirname(directory));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
      }
    }
}
