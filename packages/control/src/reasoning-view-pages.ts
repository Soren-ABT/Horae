import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { HoraeError } from '../../contracts/src/index.js';
import {
  GetUserReasoningInputSchema,
  type UserReasoningView,
} from '../../contracts/src/reasoning-assist.js';
import {
  ReasoningViewDigest,
  type UserReasoningChanges,
} from '../../contracts/src/reasoning-view-read.js';

// Each base64 result and its authenticated envelope fit in one native control frame.
export const ReasoningViewPageBytes = 512 * 1024;
export const ReasoningViewMethod = z.enum([
  'desktop.getUserReasoning',
  'desktop.startUserReasoning',
  'desktop.controlUserReasoning',
  'desktop.checkUserReasoning',
  'desktop.handoffUserReasoning',
  'desktop.adoptUserReasoning',
]);
export const OpenReasoningViewSchema = z
  .strictObject({
    method: ReasoningViewMethod,
    input: z.unknown(),
    knownDigest: ReasoningViewDigest.optional(),
  })
  .refine((request) => !request.knownDigest || request.method === 'desktop.getUserReasoning');
const CursorSchema = GetUserReasoningInputSchema.extend({
  transferId: z.uuid(),
  offset: z.number().int().positive().multipleOf(ReasoningViewPageBytes),
});
export type ReasoningViewPage = {
  kind: 'PAGE';
  taskId: string;
  workUnitId: string;
  digest: string;
  transferId: string;
  offset: number;
  totalBytes: number;
  base64: string;
};
export type ReasoningViewReply = ({ kind: 'VIEW' } & UserReasoningChanges) | ReasoningViewPage;
type Snapshot = {
  taskId: string;
  workUnitId: string;
  digest: string;
  totalBytes: number;
  storage: Buffer | number;
  expiry: NodeJS.Timeout;
};

function readBytes(snapshot: Snapshot, offset: number) {
  const length = Math.min(ReasoningViewPageBytes, snapshot.totalBytes - offset);
  if (typeof snapshot.storage !== 'number')
    return snapshot.storage.subarray(offset, offset + length);
  const bytes = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const count = readSync(snapshot.storage, bytes, read, length - read, offset + read);
    if (!count) throw new Error('REASONING_VIEW_INCOMPLETE');
    read += count;
  }
  return bytes;
}

/** Immutable snapshots bridge only a single transfer. Unlinked large files disappear on close or exit. */
export class ReasoningViewPages {
  private readonly snapshots = new Map<string, Snapshot>();
  private memoryBytes = 0;

  constructor(private readonly memoryLimit = 16 * 1024 * 1024) {}

  open(view: UserReasoningView, knownDigest?: string): ReasoningViewReply {
    const bytes = Buffer.from(JSON.stringify(view), 'utf8');
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (knownDigest === digest) return { kind: 'VIEW', digest, view: null };
    if (bytes.length <= ReasoningViewPageBytes) return { kind: 'VIEW', digest, view };
    if (this.snapshots.size >= 16) this.drop(this.snapshots.keys().next().value!);
    const transferId = randomUUID();
    let storage: Buffer | number = bytes;
    if (this.memoryBytes + bytes.length <= this.memoryLimit) {
      this.memoryBytes += bytes.length;
    } else {
      const path = join(tmpdir(), 'horae-reasoning-' + transferId);
      const fd = openSync(path, 'wx+', 0o600);
      try {
        unlinkSync(path);
        writeFileSync(fd, bytes);
      } catch (error) {
        closeSync(fd);
        throw error;
      }
      storage = fd;
    }
    const snapshot = {
      taskId: view.unit.taskId,
      workUnitId: view.unit.workUnitId,
      digest,
      totalBytes: bytes.length,
      storage,
      expiry: setTimeout(() => this.drop(transferId), 60_000).unref(),
    };
    this.snapshots.set(transferId, snapshot);
    return this.page(transferId, snapshot, 0);
  }

  read(raw: unknown): ReasoningViewPage {
    const { transferId, taskId, workUnitId, offset } = CursorSchema.parse(raw);
    const snapshot = this.snapshots.get(transferId);
    if (!snapshot || snapshot.taskId !== taskId || snapshot.workUnitId !== workUnitId)
      throw new HoraeError(
        'REASONING_VIEW_EXPIRED',
        'The requested reasoning snapshot is unavailable.',
      );
    if (offset >= snapshot.totalBytes) throw new Error('REASONING_VIEW_OFFSET');
    snapshot.expiry.refresh();
    return this.page(transferId, snapshot, offset);
  }

  private page(transferId: string, snapshot: Snapshot, offset: number): ReasoningViewPage {
    const bytes = readBytes(snapshot, offset);
    const { taskId, workUnitId, digest, totalBytes } = snapshot;
    const result = {
      kind: 'PAGE' as const,
      taskId,
      workUnitId,
      digest,
      transferId,
      totalBytes,
      offset,
      base64: bytes.toString('base64'),
    };
    if (offset + bytes.length === totalBytes) this.drop(transferId);
    return result;
  }

  private drop(id: string) {
    const entry = this.snapshots.get(id);
    if (!entry) return;
    this.snapshots.delete(id);
    clearTimeout(entry.expiry);
    if (typeof entry.storage === 'number') closeSync(entry.storage);
    else this.memoryBytes -= entry.storage.length;
  }

  close() {
    for (const id of this.snapshots.keys()) this.drop(id);
  }
}
