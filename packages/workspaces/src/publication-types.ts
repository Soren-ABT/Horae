import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { threadId } from 'node:worker_threads';
import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import { PROJECT_LIMITS, ProjectPathSchema } from '../../contracts/src/project.js';
import { WORKSPACE_LIMITS } from '../../contracts/src/workspace.js';
import { rejectLinkedFile, syncDirectory } from '../../storage/src/files.js';

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Image = z
  .string()
  .max(Math.ceil(PROJECT_LIMITS.fileBytes / 3) * 4)
  .nullable();
export const PublicationFileSchema = z.strictObject({
  root: z.string().min(1).max(4096),
  path: ProjectPathSchema,
  beforeHash: Hash.nullable(),
  afterHash: Hash.nullable(),
  before: Image,
  after: Image,
});
export const PublicationJournalSchema = z.strictObject({
  version: z.literal(1),
  id: Hash,
  checksum: Hash,
  completion: z.boolean().nullable(),
  dataDir: z.string().min(1).max(4096),
  taskId: z.string().min(1).max(128),
  commandId: z.string().min(1).max(256),
  ownerEpoch: z.number().int().nonnegative(),
  authorityVersion: z.number().int().nonnegative(),
  fromRevision: Hash,
  toRevision: Hash,
  files: z.array(PublicationFileSchema).min(1).max(WORKSPACE_LIMITS.revisionPaths),
  createdDirectories: z
    .array(z.string().min(1).max(4096))
    .max(PROJECT_LIMITS.files * PROJECT_LIMITS.depth),
});
export type PublicationJournal = z.infer<typeof PublicationJournalSchema>;
export type PublicationFile = z.infer<typeof PublicationFileSchema>;
export interface PublicationInputFile {
  root: string;
  path: string;
  beforeHash: string | null;
  afterHash: string | null;
  beforeBytes?: Buffer | null;
  afterBytes: Buffer | null;
}
export interface PublicationInput {
  taskId: string;
  commandId: string;
  ownerEpoch?: number;
  authorityVersion?: number;
  fromRevision: string;
  toRevision: string;
  files: readonly PublicationInputFile[];
}
export type PublicationDecision = 'ACCEPTED' | 'REJECTED' | 'BLOCKED';
export const PUBLICATION_DIRECTORY = 'workspace-publications';
const MAX_JOURNAL_BYTES = 4 * PROJECT_LIMITS.totalBytes;
export function publicationHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
export function publicationIdentity(value: unknown): string {
  return publicationHash(Buffer.from(canonicalJson(value)));
}
export function durablePublicationFile(path: string, value: unknown, replace = false): void {
  const temp = path + '.' + process.pid + '-' + threadId + '-' + randomUUID() + '.tmp';
  rejectLinkedFile(path);
  if (!replace && existsSync(path)) throw new Error('PUBLICATION_FILE_EXISTS');
  const serialized = canonicalJson(value);
  const size = Buffer.byteLength(serialized);
  if (size > MAX_JOURNAL_BYTES || (!replace && size === MAX_JOURNAL_BYTES))
    throw new Error('PUBLICATION_JOURNAL_TOO_LARGE');
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(fd, serialized);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    if (existsSync(temp)) unlinkSync(temp);
    throw error;
  }
  syncDirectory(dirname(path));
}
export function loadPublication(path: string): PublicationJournal {
  rejectLinkedFile(path);
  if (statSync(path).size > MAX_JOURNAL_BYTES) throw new Error('PUBLICATION_JOURNAL_TOO_LARGE');
  const bytes = readFileSync(path);
  if (bytes.length > MAX_JOURNAL_BYTES) throw new Error('PUBLICATION_JOURNAL_TOO_LARGE');
  const journal = PublicationJournalSchema.parse(JSON.parse(bytes.toString('utf8')));
  const { checksum, ...body } = journal;
  if (publicationIdentity(body) !== checksum) throw new Error('PUBLICATION_CHECKSUM_MISMATCH');
  for (const file of journal.files) {
    for (const side of ['before', 'after'] as const) {
      const image = file[side],
        hash = file[side === 'before' ? 'beforeHash' : 'afterHash'];
      if (image === null ? hash !== null : hash === null)
        throw new Error('PUBLICATION_IMAGE_MISMATCH');
      if (image !== null) {
        const bytes = Buffer.from(image, 'base64');
        if (
          bytes.length > PROJECT_LIMITS.fileBytes ||
          bytes.toString('base64') !== image ||
          publicationHash(bytes) !== hash
        )
          throw new Error('PUBLICATION_IMAGE_MISMATCH');
      }
    }
  }
  return journal;
}
