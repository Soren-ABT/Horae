import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import {
  HISTORY_ATTACHMENT_BYTES,
  HISTORY_CHUNK_CHARS,
  HISTORY_UPLOAD_BYTES,
  HISTORY_UPLOAD_CHARS,
  HistoryChunkSchema,
  HistoryImportSchema,
  HistoryUploadReferenceSchema,
  type HistoryAttachment,
  type HistoryImport,
  type HistoryImportReport,
  type HistoryAttachmentPage,
} from '../../contracts/src/history-import.js';
import { ArtifactStore } from '../../storage/src/index.js';

interface Port {
  request<T>(method: string, input?: unknown): Promise<T>;
}
const TASK = z.strictObject({ taskId: IdentifierSchema });
const PART_BYTES = 384 * 1024;
const Request = z.strictObject({
  action: z.enum(['part', 'finish', 'get', 'attachment']),
  input: z.unknown(),
});

export async function uploadHistory(
  port: Port,
  input: HistoryImport,
): Promise<HistoryImportReport> {
  const { data, ...fields } = HistoryImportSchema.parse(input);
  if (data.length <= HISTORY_CHUNK_CHARS)
    return port.request('desktop.history', { action: 'finish', input: { ...fields, data } });
  const uploadId = randomUUID();
  for (let offset = 0; offset < data.length; offset += HISTORY_CHUNK_CHARS)
    await port.request('desktop.history', {
      action: 'part',
      input: { uploadId, offset, data: data.slice(offset, offset + HISTORY_CHUNK_CHARS) },
    });
  return port.request('desktop.history', { action: 'finish', input: { ...fields, uploadId } });
}

export class HistoryCoordinator {
  private readonly uploads = new Map<
    string,
    { parts: string[]; length: number; expiresAt: number }
  >();
  constructor(
    private readonly dataDir: string,
    private readonly kernel: Port,
    private readonly changed: () => void,
  ) {}

  handle(raw: unknown): Promise<unknown> | boolean {
    const { action, input } = Request.parse(raw);
    switch (action) {
      case 'part':
        return this.part(input);
      case 'finish':
        return this.finish(input);
      case 'get':
        return this.kernel.request('history.importReport', TASK.parse(input));
      case 'attachment':
        return this.attachment(input);
    }
  }

  private part(raw: unknown): boolean {
    const { uploadId, offset, data } = HistoryChunkSchema.parse(raw);
    const now = Date.now();
    for (const [id, upload] of this.uploads) if (upload.expiresAt <= now) this.uploads.delete(id);
    const current = this.uploads.get(uploadId) ?? {
      parts: [],
      length: 0,
      expiresAt: now + 120_000,
    };
    if (
      offset !== current.length ||
      current.length + data.length > HISTORY_UPLOAD_CHARS ||
      (!offset && this.uploads.size >= 4)
    )
      throw new HoraeError(
        'HISTORY_UPLOAD_CONFLICT',
        'History upload is outside its current range',
      );
    current.parts.push(data);
    current.length += data.length;
    this.uploads.set(uploadId, current);
    return true;
  }

  private input(raw: unknown) {
    const ref = HistoryUploadReferenceSchema.safeParse(raw);
    if (!ref.success) return HistoryImportSchema.parse(raw);
    const { uploadId, ...fields } = ref.data;
    const entry = this.uploads.get(uploadId);
    this.uploads.delete(uploadId);
    if (!entry || entry.expiresAt <= Date.now())
      throw new HoraeError('HISTORY_UPLOAD_NOT_FOUND', 'History upload expired');
    return HistoryImportSchema.parse({ ...fields, data: entry.parts.join('') });
  }

  private async finish(raw: unknown): Promise<HistoryImportReport> {
    const { data, ...fields } = this.input(raw);
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.length > HISTORY_UPLOAD_BYTES || bytes.toString('base64') !== data)
      throw new HoraeError('HISTORY_UPLOAD_INVALID', 'Expected canonical Base64 history bytes');
    const artifacts = new ArtifactStore(this.dataDir);
    try {
      const { hash } = artifacts.put(bytes);
      const report = await this.kernel.request<HistoryImportReport>('history.import', {
        ...fields,
        originalHash: hash,
        bytes: bytes.length,
      });
      this.changed();
      return report;
    } finally {
      artifacts.close();
    }
  }

  private async attachment(raw: unknown): Promise<HistoryAttachmentPage> {
    const { offset, ...ref } = TASK.extend({
      attachmentId: IdentifierSchema,
      offset: z.number().int().min(0).max(HISTORY_ATTACHMENT_BYTES).default(0),
    }).parse(raw);
    const attachment = await this.kernel.request<HistoryAttachment>('history.attachment', ref);
    if (!attachment.artifactHash) return { attachment, dataBase64: null, nextOffset: null };
    const artifacts = new ArtifactStore(this.dataDir, { readOnly: true });
    try {
      const bytes = artifacts.read(attachment.artifactHash, HISTORY_ATTACHMENT_BYTES);
      if (bytes.length !== attachment.bytes || offset >= bytes.length)
        throw new HoraeError(
          'HISTORY_ATTACHMENT_RANGE',
          'Attachment offset is outside its retained bytes',
        );
      const end = Math.min(bytes.length, offset + PART_BYTES);
      return {
        attachment,
        dataBase64: bytes.subarray(offset, end).toString('base64'),
        nextOffset: end < bytes.length ? end : null,
      };
    } finally {
      artifacts.close();
    }
  }
}
