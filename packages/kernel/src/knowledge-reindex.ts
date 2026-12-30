import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import { KnowledgeSummarySchema, type KnowledgeSummary } from '../../contracts/src/knowledge.js';
import { ListKnowledgeCollectionsInputSchema } from '../../contracts/src/user-knowledge.js';
import { probeKnowledgeService } from '../../knowledge/src/broker.js';
import {
  REINDEX_FORMAT,
  assertReindexSuccessor,
  generationInfo,
  indexInfo,
  publishReindex,
  readRegisteredGeneration,
  reindexSegments,
  verifyReindexSource,
} from '../../knowledge/src/reindex.js';
import { ArtifactStore, CURRENT_SCHEMA_VERSION, Store } from '../../storage/src/index.js';
import { rejectLinkedFile } from '../../storage/src/files.js';
import { assertDataPublicationAllowed } from '../../storage/src/maintenance.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { registeredAttachmentCollection } from './prepared-attachments.js';
import { controlIdentity, controlReceipt } from './worker-control-receipts.js';

type Registry = Pick<Store, 'getRecord' | 'getReceipt'>;
type Target = { collectionId: string; generationHash: string };
type Identity = { id: string; hash: string };

// Opening a full actor would also recover unrelated tasks and network operations.
// Preview uses a read-only connection and the same registration checks as the actor.
function readProfile<T>(
  dataDir: string,
  action: (registry: Registry, artifacts: ArtifactStore, db: Database.Database) => T,
) {
  assertDataPublicationAllowed(dataDir);
  const artifacts = new ArtifactStore(dataDir, { readOnly: true });
  try {
    const path = join(dataDir, 'horae.db');
    for (const suffix of ['', '-wal', '-shm', '-journal']) rejectLinkedFile(path + suffix);
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      if (db.pragma('user_version', { simple: true }) !== CURRENT_SCHEMA_VERSION)
        throw Error('MAINTENANCE_REQUIRES_CURRENT_SCHEMA');
      const records = db.prepare<[string, string], { json: string }>(
        'SELECT json FROM records WHERE kind = ? AND id = ?',
      );
      const receipts = db.prepare<[string], { hash: string; json: string }>(
        'SELECT hash, json FROM receipts WHERE id = ?',
      );
      const registry: Registry = {
        getRecord<T>(kind: string, id: string) {
          if (kind !== 'knowledge-collection') throw Error('PUBLIC_KNOWLEDGE_REQUIRED');
          const row = records.get(kind, id);
          return row ? (JSON.parse(row.json) as T) : undefined;
        },
        getReceipt(id) {
          const row = receipts.get(id);
          return row && { hash: row.hash, result: JSON.parse(row.json) };
        },
      };
      return db.transaction(() => {
        const row = db
          .prepare<[], { json: string }>("SELECT json FROM metadata WHERE key='writer-owner'")
          .get();
        if (row) {
          const owner = JSON.parse(row.json);
          if (
            owner.ownerId !== null &&
            (!Number.isSafeInteger(owner.expiresAt) || owner.expiresAt > Date.now())
          )
            throw Error('OWNER_BUSY');
        }
        return action(registry, artifacts, db);
      })();
    } finally {
      db.close();
    }
  } finally {
    artifacts.close();
  }
}

export function listRegisteredKnowledge(dataDir: string, raw: unknown) {
  const { limit, offset } = ListKnowledgeCollectionsInputSchema.parse(raw);
  return readProfile(dataDir, (registry, artifacts, db) => {
    const { total } = db
      .prepare<[], { total: number }>(
        "SELECT count(*) AS total FROM records WHERE kind='knowledge-collection'",
      )
      .get()!;
    const rows = db
      .prepare<[number, number], { id: string }>(
        "SELECT id FROM records WHERE kind='knowledge-collection' ORDER BY json_extract(json,'$.summary.createdAt') DESC, json_extract(json,'$.summary.id'), id LIMIT ? OFFSET ?",
      )
      .all(limit, offset);
    const collections = rows.map(({ id }) => {
      const [collectionId, generationHash, ...rest] = id.split(':');
      if (!collectionId || !generationHash || rest.length)
        throw Error('INVALID_KNOWLEDGE_REGISTRATION');
      const { summary } = registeredAttachmentCollection(registry, collectionId, generationHash);
      return generationInfo(summary, readRegisteredGeneration(artifacts, summary));
    });
    const next = offset + collections.length;
    return { collections, total, nextOffset: next < total ? next : null };
  });
}

function identityFor(target: Target): Identity {
  const hash = createHash('sha256')
    .update(canonicalJson({ operation: 'knowledge-reindex-v1', ...target, ...REINDEX_FORMAT }))
    .digest('hex');
  return { id: 'knowledge-reindex-' + hash, hash };
}

function inspect(registry: Registry, artifacts: ArtifactStore, target: Target, identity: Identity) {
  // Check the exact public registration before opening any supplied hash, including on replay.
  const { summary } = registeredAttachmentCollection(
    registry,
    target.collectionId,
    target.generationHash,
  );
  const source = readRegisteredGeneration(artifacts, summary);
  const info = generationInfo(summary, source);
  if (source.sparseIndex) {
    verifyReindexSource(artifacts, source);
    return {
      status: 'CURRENT',
      source: info,
      targetGenerationHash: summary.generationHash,
      index: indexInfo(source, source.sparseIndex),
    } as const;
  }
  const receipt = controlReceipt(registry, identity);
  if (receipt.found) {
    const result = KnowledgeSummarySchema.parse(receipt.result);
    const registered = registeredAttachmentCollection(
      registry,
      target.collectionId,
      result.generationHash,
    );
    if (canonicalJson(registered.summary) !== canonicalJson(result))
      throw Error('KNOWLEDGE_REINDEX_RECEIPT_MISMATCH');
    const successor = readRegisteredGeneration(artifacts, result);
    const index = assertReindexSuccessor(source, target.generationHash, successor);
    verifyReindexSource(artifacts, successor);
    return {
      status: 'ALREADY_REINDEXED',
      source: info,
      targetGenerationHash: result.generationHash,
      index: indexInfo(successor, index),
    } as const;
  }
  verifyReindexSource(artifacts, source);
  return { status: 'PENDING', source: info, generation: source, summary } as const;
}

function assertSource(authority: KnowledgeAuthority, summary: KnowledgeSummary) {
  if (
    canonicalJson(authority.summary(summary.id, summary.generationHash)) !== canonicalJson(summary)
  )
    throw Error('KNOWLEDGE_SUMMARY_MISMATCH');
}

async function commitReindex(dataDir: string, target: Target, identity: Identity) {
  const store = new Store(dataDir, { requireCurrentSchema: true, fileMustExist: true });
  let artifacts: ArtifactStore | undefined;
  const id = randomUUID();
  let epoch: number | undefined;
  const leaseMs = 60_000;
  try {
    // Hold the writer lease and a producer pin across artifact creation, MCP probe and commit.
    epoch = store.claimOwner(id, Date.now(), leaseMs);
    artifacts = new ArtifactStore(dataDir);
    const state = inspect(store, artifacts, target, identity);
    if (state.status !== 'PENDING') return state;
    const index = reindexSegments(artifacts, state.generation, true);
    const summary = publishReindex(artifacts, state.generation, target.generationHash, index);
    if (!store.heartbeat(id, epoch, Date.now(), leaseMs)) throw Error('STALE_OWNER');
    const catalog = await probeKnowledgeService(dataDir, summary.generationHash);
    if (!store.heartbeat(id, epoch, Date.now(), leaseMs)) throw Error('STALE_OWNER');
    const authority = new KnowledgeAuthority(store, artifacts);
    const lease = epoch;
    store.transaction(() => {
      store.assertOwner(id, lease, Date.now());
      assertSource(authority, state.summary);
      const result = authority.register({ summary, catalog });
      const key = controlIdentity(identity);
      store.putReceipt(key.id, key.hash, result);
      store.assertOwner(id, lease, Date.now());
    });
    return {
      status: 'REINDEXED',
      source: state.source,
      targetGenerationHash: summary.generationHash,
      index: indexInfo(state.generation, index),
    } as const;
  } finally {
    try {
      if (epoch !== undefined) store.releaseOwner(id, epoch);
    } finally {
      artifacts?.close();
      store.close();
    }
  }
}

export async function reindexRegisteredKnowledge(dataDir: string, input: Target, apply: boolean) {
  const target = {
    collectionId: KnowledgeSummarySchema.shape.id.parse(input.collectionId),
    generationHash: KnowledgeSummarySchema.shape.generationHash.parse(input.generationHash),
  };
  const identity = identityFor(target);
  const preview = readProfile(dataDir, (registry, artifacts) => {
    const state = inspect(registry, artifacts, target, identity);
    if (state.status !== 'PENDING') return state;
    if (apply) return null;
    const index = reindexSegments(artifacts, state.generation, false);
    return {
      status: 'WOULD_REINDEX',
      source: state.source,
      targetGenerationHash: null,
      index: indexInfo(state.generation, index),
    } as const;
  });
  return {
    mode: apply ? 'apply' : 'dry-run',
    ...(preview ?? (await commitReindex(dataDir, target, identity))),
  };
}
