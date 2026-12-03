import { HoraeError } from '../../contracts/src/index.js';
import {
  STORAGE_SEGMENT_KEYS,
  STORAGE_SEGMENT_LABELS,
  StorageBreakdownSchema,
  StorageBreakdownInputSchema,
  segmentOfKind,
  type StorageBreakdown,
  type StorageSegment,
  type StorageSegmentKey,
} from '../../contracts/src/storage-breakdown.js';
import { directoryUsage } from '../../storage/src/index.js';
import type { Store } from '../../storage/src/index.js';

/**
 * Measure where the bytes are.
 *
 * The numbers here are **measurements, not estimates**, because a storage page
 * exists to justify a deletion decision. Two rules follow from that:
 *
 * - `totalBytes` is literally the sum of the segments. The directory on disk is
 *   reported separately; SQLite pages, indexes and the WAL are not silently
 *   folded into a product slice.
 * - A record is attributed to exactly one slice. Records are grouped by
 *   `(kind, taskId)` in one SQL pass, so nothing can be counted twice, and a
 *   record whose kind names a subagent family stays in that family even though it
 *   also carries the parent task id.
 */

export interface StorageUsageHost {
  dataDir: string;
  artifactDirectory: string;
  /** Task ids whose conversation is archived; decides chat vs archive. */
  archivedTasks(): ReadonlySet<string>;
  now(): string;
}

interface KindRow {
  kind: string;
  taskId: string | null;
  bytes: number;
  items: number;
}

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/**
 * One pass over the records table, grouped by kind and owning task.
 *
 * Two details decide whether the numbers are right:
 *
 * - `length(CAST(json AS BLOB))` is **bytes**; plain `length()` on a TEXT column
 *   counts characters and would understate a CJK-heavy store by up to 3x.
 * - `task` records key their task id under the `id` column rather than `taskId`,
 *   so reading only the `taskId` path would file every task row under "other".
 */
const KIND_ROWS = [
  'SELECT kind AS kind,',
  "       COALESCE(json_extract(json, '$.taskId'),",
  "                CASE WHEN kind = 'task' THEN id END) AS taskId,",
  '       SUM(length(CAST(json AS BLOB)) + length(CAST(id AS BLOB))) AS bytes,',
  '       COUNT(*) AS items',
  '  FROM records',
  ' GROUP BY kind, taskId',
].join('\n');

export class StorageUsageAuthority {
  constructor(
    private readonly store: Store,
    private readonly host: StorageUsageHost,
  ) {}

  /** Read-only entry point used by the IPC layer: measure, never persist. */
  read(raw: unknown): StorageBreakdown {
    StorageBreakdownInputSchema.parse(raw);
    return this.measure();
  }

  measure(): StorageBreakdown {
    const kinds = this.kindRows();
    const archived = this.host.archivedTasks();
    const buckets = new Map<StorageSegmentKey, Map<string, { bytes: number; items: number }>>();
    for (const key of STORAGE_SEGMENT_KEYS) buckets.set(key, new Map());
    for (const row of kinds) {
      const segment = this.segmentFor(row, archived);
      const byKind = buckets.get(segment)!;
      const current = byKind.get(row.kind) ?? { bytes: 0, items: 0 };
      byKind.set(row.kind, {
        bytes: current.bytes + row.bytes,
        items: current.items + row.items,
      });
    }
    const segments: StorageSegment[] = STORAGE_SEGMENT_KEYS.map((key) => {
      const byKind = [...buckets.get(key)!.entries()].sort(
        (left, right) => right[1].bytes - left[1].bytes,
      );
      return {
        key,
        label: STORAGE_SEGMENT_LABELS[key],
        bytes: byKind.reduce((sum, entry) => sum + entry[1].bytes, 0),
        items: byKind.reduce((sum, entry) => sum + entry[1].items, 0),
        topKinds: byKind
          .filter((entry) => entry[1].bytes > 0)
          .slice(0, 8)
          .map((entry) => entry[0]),
      };
    });
    const artifacts = directoryUsage(this.host.artifactDirectory);
    const disk = directoryUsage(this.host.dataDir);
    const breakdown = StorageBreakdownSchema.parse({
      computedAt: this.host.now(),
      totalBytes: segments.reduce((sum, segment) => sum + segment.bytes, 0),
      diskBytes: disk.bytes,
      artifactBytes: artifacts.bytes,
      segments,
      counts: {
        records: segments.reduce((sum, segment) => sum + segment.items, 0),
        artifacts: artifacts.files,
        tasks: this.countOf('task'),
        archivedTasks: archived.size,
      },
      paths: { dataDir: this.host.dataDir, artifacts: this.host.artifactDirectory },
    });
    return breakdown;
  }

  private countOf(kind: string): number {
    const row = this.store.db
      .prepare('SELECT COUNT(*) AS n FROM records WHERE kind = ?')
      .get(kind) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * One pass over `records`, grouped by kind and owning task.
   *
   * `length(CAST(json AS BLOB))` is bytes; plain `length()` on a TEXT column would
   * count characters and understate a CJK-heavy store by up to 3x.
   */
  private kindRows(): KindRow[] {
    const rows = this.store.db.prepare(KIND_ROWS).all() as Array<{
      kind: string;
      taskId: string | null;
      bytes: number | null;
      items: number;
    }>;
    return rows.map((row) => ({
      kind: String(row.kind),
      taskId: row.taskId === null || row.taskId === undefined ? null : String(row.taskId),
      bytes: Number(row.bytes ?? 0),
      items: Number(row.items),
    }));
  }

  /**
   * Name first, then the owning task.
   *
   * A record with no task id is application state (connections, presets, imported
   * projects), which is what the `other` slice is for. Filing it as chat would
   * make "delete this conversation" look like it frees bytes it never owned.
   */
  private segmentFor(row: KindRow, archived: ReadonlySet<string>): StorageSegmentKey {
    const base = segmentOfKind(row.kind);
    if (base !== 'chat') return base;
    if (row.taskId === null) return 'other';
    return archived.has(row.taskId) ? 'archive' : 'chat';
  }

  /** Guard for the invariant the schema already enforces; kept for callers that build a view. */
  static assertComplete(breakdown: StorageBreakdown): void {
    if (breakdown.segments.length !== STORAGE_SEGMENT_KEYS.length)
      fail('STORAGE_SEGMENTS_INCOMPLETE', 'Storage measurement is missing a slice');
  }
}
