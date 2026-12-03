import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { ARTIFACT_HASH } from '../../storage/src/artifacts.js';
import {
  artifactRetentionPolicy,
  conservativeHashHints,
  eventRetentionPolicy,
  metadataRetentionPolicy,
  recordRetentionPolicy,
  receiptRetentionPolicy,
  type RetentionArtifactFormat,
  type RetentionEdge,
  type RetentionPolicyResult,
} from './artifact-retention-policy.js';

const POLICY = 'artifact-retention-graph-v2';
type ReadStore = Pick<Store, 'db' | 'dataDir'>;
interface FileIdentity {
  name: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  regular: boolean;
}
type SnapshotEntry = NonNullable<RetentionPolicyResult['snapshots']>[number];
interface SnapshotContext {
  root: string;
  records: Map<string, SnapshotEntry>;
  visited: Set<SnapshotEntry>;
}
export interface RetentionBlocker {
  code: string;
  root: string;
  detail?: string;
}
export interface ArtifactRetentionReport {
  policyVersion: typeof POLICY;
  status: 'READY' | 'BLOCKED' | 'STALE';
  /** A dry-run is never deletion authority, including a READY result. */
  canDelete: false;
  dataDir: string;
  stamp: string;
  roots: number;
  artifacts: number;
  artifactBytes: number;
  retained: Array<{ hash: string; bytes: number; sources: string[] }>;
  /** Unclaimed bytes are diagnostic when blocked; they are not candidates. */
  unclaimed: { count: number; bytes: number };
  orphanCandidates: Array<{ hash: string; bytes: number }>;
  blockers: RetentionBlocker[];
}

function inventory(artifacts: ArtifactStore): FileIdentity[] {
  return readdirSync(artifacts.directory)
    .sort()
    .map((name) => {
      const stat = lstatSync(join(artifacts.directory, name));
      return {
        name,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        regular: stat.isFile() && !stat.isSymbolicLink(),
      };
    });
}
const tables = [
  ['records', 'SELECT kind,id,json FROM records ORDER BY kind,id'],
  ['receipts', 'SELECT id,hash,json FROM receipts ORDER BY id'],
  ['events', 'SELECT seq,task_id,type,json,created_at FROM events ORDER BY seq'],
  ['metadata', 'SELECT key,json FROM metadata ORDER BY key'],
] as const;
function roots(
  store: ReadStore,
  visit?: (table: string, row: Record<string, unknown>) => void,
): string {
  const digest = createHash('sha256');
  digest.update(String(store.db.pragma('user_version', { simple: true })));
  for (const [table, query] of tables) {
    digest.update(table);
    for (const raw of store.db.prepare(query).iterate()) {
      const row = raw as Record<string, unknown>;
      digest.update(JSON.stringify(row));
      visit?.(table, row);
    }
  }
  return digest.digest('hex');
}
function stamp(rootHash: string, files: FileIdentity[]): string {
  return createHash('sha256')
    .update(POLICY)
    .update(rootHash)
    .update(JSON.stringify(files))
    .digest('hex');
}
function readableError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240);
}

class RetentionScan {
  readonly blockers: RetentionBlocker[] = [];
  readonly reasons = new Map<string, Set<string>>();
  readonly verified = new Set<string>();
  readonly pending: Array<RetentionEdge & { root: string; historical?: SnapshotContext }> = [];
  readonly visited = new Set<string>();
  readonly visitedRoots = new Set<string>();
  readonly files: Map<string, FileIdentity>;
  count = 0;
  constructor(
    private readonly artifacts: ArtifactStore,
    files: FileIdentity[],
    private readonly store: ReadStore,
  ) {
    this.files = new Map(
      files
        .filter((file) => ARTIFACT_HASH.test(file.name) && file.regular)
        .map((file) => [file.name, file]),
    );
    for (const file of files)
      if (!ARTIFACT_HASH.test(file.name) || !file.regular)
        this.blockers.push({
          code: file.name.startsWith('.tmp-')
            ? 'ARTIFACT_PUBLICATION_PENDING'
            : 'UNSUPPORTED_ARTIFACT_ENTRY',
          root: `artifacts:${file.name}`,
        });
  }
  private add(
    hash: string,
    format: RetentionArtifactFormat,
    source: string,
    historical?: SnapshotContext,
  ): void {
    const reasons = this.reasons.get(hash) ?? new Set<string>();
    reasons.add(source);
    this.reasons.set(hash, reasons);
    const key = `${hash}:${format}:${historical?.root ?? 'live'}`;
    if (!this.visited.has(key)) {
      this.visited.add(key);
      this.pending.push({
        hash,
        format,
        path: '',
        root: source,
        ...(historical ? { historical } : {}),
      });
    }
  }
  private apply(value: RetentionPolicyResult, root: string, historical?: SnapshotContext): void {
    for (const code of value.blockers)
      if (!historical || !code.startsWith('UNSETTLED_')) this.blockers.push({ code, root });
    const context = value.snapshots
      ? {
          root,
          records: new Map([
            ...(historical?.records ?? []),
            ...value.snapshots.map((entry): [string, SnapshotEntry] => [
              `${entry.kind}:${entry.id}`,
              entry,
            ]),
          ]),
          visited: historical?.visited ?? new Set<SnapshotEntry>(),
        }
      : historical;
    for (const reference of value.edges)
      this.add(reference.hash, reference.format, `${root}.${reference.path}`, context);
    for (const snapshot of value.snapshots ?? []) this.snapshot(snapshot, context!);
    for (const [index, event] of (value.historicalEvents ?? []).entries())
      this.apply(
        eventRetentionPolicy(event.type, event.payload),
        `${root}.events[${index}]`,
        context ?? { root, records: new Map(), visited: new Set() },
      );
    for (const reference of value.records ?? []) {
      const snapshot = context?.records.get(`${reference.kind}:${reference.id}`);
      if (snapshot) {
        this.snapshot(snapshot, context!);
        continue;
      }
      const row = this.store.db
        .prepare('SELECT kind,id,json FROM records WHERE kind=? AND id=?')
        .get(reference.kind, reference.id) as Record<string, unknown> | undefined;
      if (row) this.root('records', row);
      else
        this.blockers.push({
          code: 'MISSING_REFERENCED_RECORD',
          root: `${root}.${reference.path}`,
          detail: `${reference.kind}:${reference.id}`,
        });
    }
  }
  private snapshot(value: SnapshotEntry, context: SnapshotContext): void {
    const identity = `${value.kind}:${value.id}`;
    if (context.visited.has(value)) return;
    context.visited.add(value);
    const root = `${context.root}.snapshots:${value.path ?? identity}`;
    this.hints(value.value, root);
    this.apply(recordRetentionPolicy(value.kind, value.id, value.value), root, context);
  }
  private hints(value: unknown, root: string): void {
    for (const hash of conservativeHashHints(value))
      if (this.files.has(hash)) this.add(hash, 'conservative', `${root}:conservative-extra`);
  }
  root(table: string, row: Record<string, unknown>): void {
    const identity = `${table}:${String(row.kind ?? row.type ?? '')}:${String(row.id ?? row.key ?? row.seq)}`;
    if (this.visitedRoots.has(identity)) return;
    this.visitedRoots.add(identity);
    this.count++;
    try {
      const value: unknown = JSON.parse(row.json as string);
      this.hints(value, identity);
      if (table === 'records')
        this.apply(recordRetentionPolicy(row.kind as string, row.id as string, value), identity);
      else if (table === 'metadata')
        this.apply(metadataRetentionPolicy(row.key as string, value), identity);
      else if (table === 'events')
        this.apply(eventRetentionPolicy(row.type as string, value), identity);
      else if (table === 'receipts') this.apply(receiptRetentionPolicy(value), identity);
      // Receipts and events are permanent generic JSON roots. Preserve any literal
      // artifact address they contain; no event/status/age filter retires a root.
    } catch (error) {
      this.blockers.push({
        code: 'UNREADABLE_OR_UNSUPPORTED_ROOT',
        root: identity,
        detail: readableError(error),
      });
    }
  }
  follow(): void {
    while (this.pending.length) {
      const next = this.pending.pop()!;
      try {
        const bytes = this.artifacts.read(next.hash);
        this.verified.add(next.hash);
        const text = bytes.toString('utf8');
        let value: unknown = text;
        if (next.format !== 'model-output') {
          try {
            value = JSON.parse(text);
          } catch {
            if (next.format !== 'opaque' && next.format !== 'conservative')
              throw new Error('STRUCTURED_ARTIFACT_NOT_JSON');
          }
        }
        this.hints(value, `artifact:${next.hash}`);
        this.apply(
          artifactRetentionPolicy(next.format, value),
          `artifact:${next.hash}`,
          next.historical,
        );
      } catch (error) {
        this.blockers.push({
          code: 'MISSING_CORRUPT_OR_UNSUPPORTED_ARTIFACT',
          root: `artifact:${next.hash}`,
          detail: readableError(error),
        });
      }
    }
    // Invalid unclaimed files cannot be certified as disposable objects either.
    for (const file of this.files.values())
      if (!this.verified.has(file.name)) {
        try {
          this.artifacts.read(file.name);
          this.verified.add(file.name);
        } catch (error) {
          this.blockers.push({
            code: 'CORRUPT_UNCLAIMED_ARTIFACT',
            root: `artifact:${file.name}`,
            detail: readableError(error),
          });
        }
      }
  }
}

/**
 * Offline maintenance read: scan all durable roots without retiring history.
 * Run under writer quiescence for a stable report; concurrent changes invalidate it.
 * Never pass its retained set to prune: put-before-reference windows are not fenced.
 */
export function planArtifactRetention(
  store: ReadStore,
  artifacts: ArtifactStore,
): ArtifactRetentionReport {
  if (resolve(artifacts.directory) !== resolve(join(store.dataDir, 'artifacts')))
    throw new Error('RETENTION_STORE_MISMATCH');
  if (store.db.inTransaction) throw new Error('RETENTION_INSIDE_TRANSACTION');
  const files = inventory(artifacts);
  const scan = new RetentionScan(artifacts, files, store);
  const rootHash = store.db
    .transaction(() => roots(store, (table, row) => scan.root(table, row)))
    .deferred();
  scan.follow();
  const originalStamp = stamp(rootHash, files);
  const changed = stamp(roots(store), inventory(artifacts)) !== originalStamp;
  if (changed) scan.blockers.push({ code: 'SNAPSHOT_CHANGED', root: 'store' });
  const unclaimed = [...scan.files.values()].filter((file) => !scan.reasons.has(file.name));
  return {
    policyVersion: POLICY,
    status: changed ? 'STALE' : scan.blockers.length ? 'BLOCKED' : 'READY',
    canDelete: false,
    dataDir: store.dataDir,
    stamp: originalStamp,
    roots: scan.count,
    artifacts: scan.files.size,
    artifactBytes: [...scan.files.values()].reduce((sum, file) => sum + file.size, 0),
    retained: [...scan.reasons]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([hash, sources]) => ({
        hash,
        bytes: scan.files.get(hash)?.size ?? 0,
        sources: [...sources].sort(),
      })),
    unclaimed: {
      count: unclaimed.length,
      bytes: unclaimed.reduce((sum, file) => sum + file.size, 0),
    },
    orphanCandidates: scan.blockers.length
      ? []
      : unclaimed.map((file) => ({ hash: file.name, bytes: file.size })),
    blockers: scan.blockers,
  };
}

/** Authority roots only; GC quarantine changes the file inventory, never this digest. */
export function artifactRetentionRootStamp(store: ReadStore): string {
  return roots(store);
}

/** Recompute after every write/publication; a matching stamp still grants no deletion. */
export function isArtifactRetentionPlanCurrent(
  store: ReadStore,
  artifacts: ArtifactStore,
  plan: ArtifactRetentionReport,
): boolean {
  if (
    plan.policyVersion !== POLICY ||
    resolve(plan.dataDir) !== resolve(store.dataDir) ||
    resolve(artifacts.directory) !== resolve(join(store.dataDir, 'artifacts'))
  )
    return false;
  return stamp(roots(store), inventory(artifacts)) === plan.stamp;
}
