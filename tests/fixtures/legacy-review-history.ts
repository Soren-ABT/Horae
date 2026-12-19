import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { ArtifactStore, openStore } from '../../packages/storage/src/index.js';
import { randomUUID } from 'node:crypto';
import { Engine } from '../../packages/kernel/src/engine.js';

type Sample = 'single' | 'paired' | 'seventeen' | 'generations' | 'unicode' | 'sequential';
type FrozenRows = {
  version: 1;
  source: string;
  taskId: string;
  configHash?: string;
  workUnitId?: string;
  artifacts: Record<string, string | { base64: string }>;
  tables: {
    records: { kind: string; id: string; json: string }[];
    receipts: { id: string; hash: string; json: string }[];
    events: { seq: number; task_id: string; type: string; json: string; created_at: string }[];
    metadata: { key: string; json: string }[];
  };
};

/** Synthetic sessions recorded by the real, pre-removal writers at commit 20a53ef5. */
export function legacyReviewDirectory(sample: Sample) {
  const snapshot: FrozenRows = JSON.parse(
    brotliDecompressSync(
      readFileSync(new URL(`./legacy-review-history/${sample}.json.br`, import.meta.url)),
    ).toString('utf8'),
  );
  if (snapshot.version !== 1 || snapshot.source !== '20a53ef5')
    throw new Error('Unexpected history fixture');
  const directory = mkdtempSync(join(tmpdir(), 'horae-stage-recall-'));
  const store = openStore(directory);
  const artifacts = new ArtifactStore(directory);
  try {
    for (const [expected, content] of Object.entries(snapshot.artifacts)) {
      const bytes = typeof content === 'string' ? content : Buffer.from(content.base64, 'base64');
      if (artifacts.put(bytes).hash !== expected) throw new Error('Corrupt history fixture');
    }
    store.transaction(() => {
      const records = store.db.prepare('INSERT INTO records(kind,id,json) VALUES(@kind,@id,@json)');
      for (const row of snapshot.tables.records) records.run(row);
      const receipts = store.db.prepare(
        'INSERT INTO receipts(id,hash,json) VALUES(@id,@hash,@json)',
      );
      for (const row of snapshot.tables.receipts) receipts.run(row);
      const events = store.db.prepare(
        'INSERT INTO events(seq,task_id,type,json,created_at) VALUES(@seq,@task_id,@type,@json,@created_at)',
      );
      for (const row of snapshot.tables.events) events.run(row);
      const metadata = store.db.prepare(
        'INSERT OR REPLACE INTO metadata(key,json) VALUES(@key,@json)',
      );
      for (const row of snapshot.tables.metadata) {
        if (row.key !== 'writer-owner') metadata.run(row);
      }
    });
  } finally {
    artifacts.close();
    store.close();
  }
  const close = () => {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-stage-recall-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return {
    directory,
    taskId: snapshot.taskId,
    workUnitId: snapshot.workUnitId,
    configHash: snapshot.configHash,
    close,
  };
}

export function openLegacyReview(sample: Sample) {
  const history = legacyReviewDirectory(sample);
  const store = openStore(history.directory);
  const artifacts = new ArtifactStore(history.directory);
  const id = randomUUID();
  const engine = new Engine(store, artifacts, {
    id,
    epoch: store.claimOwner(id, Date.now(), 60000),
  });
  const close = () => {
    artifacts.close();
    store.close();
    history.close();
  };
  return { ...history, engine, store, artifacts, close };
}
