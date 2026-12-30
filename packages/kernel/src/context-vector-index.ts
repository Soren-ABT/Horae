import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { ContextAuxiliary } from '../../contracts/src/context-management.js';
import type { RealModelBinding } from '../../contracts/src/model-execution.js';
import type { ModelEntry } from '../../contracts/src/model-resources.js';
import type { KnowledgeCorpus } from '../../knowledge/src/corpus.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

type PlannedBlock = ReturnType<KnowledgeCorpus['indexBlocks']>[number];
type IndexBlock = Omit<PlannedBlock, 'wireBytes'>;
type Indexed = IndexBlock & { vectorHash: string };
type Spec = NonNullable<ModelEntry['capabilities']['embedding']>;
type Manifest = {
  indexId: string;
  generationHash: string;
  model: RealModelBinding;
  embedding: Spec;
  blocks: Indexed[];
  packed: string[];
};
export const VECTOR_INDEX_VERSION = 'unique-utf8-l2-f64-v2';
const pageSize = 256;
const packedBudget = 64 * 1024 * 1024;
const digest = (key: unknown) => createHash('sha256').update(canonicalJson(key)).digest('hex');

export interface SemanticIndex {
  id: string;
  generationHash: string;
  authorizationHash: string;
  modelBinding: RealModelBinding;
  embedding: Spec;
  chunkerVersion: string;
  status: 'BUILDING' | 'READY' | 'FAILED' | 'WAITING_RECOVERY' | 'INTERRUPTED';
  reason?: string | null;
  calls: string[];
  completedOperations?: string[];
  startedAt: number;
  completedAt?: number;
  elapsedMs?: number;
  indexedBytes: number;
  blocks: number;
  manifestHash: string | null;
  planPages: string[];
  cursor: number;
}
export function batchSizeFor(spec: Spec) {
  return Math.max(1, Math.min(8, Math.floor(170000 / (spec.dimensions * 24))));
}

/** Preflight the entire ordered plan with exactly the same UTF-8 reservation
 * and maximum batch width as dispatch. An oversized last row must not be
 * discovered only after charging the user for all of the preceding batches. */
export function plannedCalls(blocks: PlannedBlock[], spec: Spec, ceiling: number) {
  const size = batchSizeFor(spec);
  const fixed =
    1 +
    Buffer.byteLength(
      canonicalJson({
        input: [],
        dimensions: spec.dimensions,
        ...(spec.sendInputType ? { inputType: 'document' } : {}),
      }),
    );
  let calls = 0,
    width = 0,
    bytes = fixed;
  for (const { wireBytes } of blocks) {
    if (fixed + wireBytes > ceiling)
      throw new HoraeError(
        'CONTEXT_AUXILIARY_CAPACITY',
        'An embedding input exceeds model capacity',
      );
    if (!width || width === size || bytes + 1 + wireBytes > ceiling) {
      calls++;
      width = 0;
      bytes = fixed;
    }
    bytes += wireBytes + (width ? 1 : 0);
    width++;
  }
  return calls;
}
function invalid(): never {
  throw new HoraeError(
    'SEMANTIC_INDEX_INVALID',
    'Vector space, input or published manifest differs',
  );
}

/** Immutable plan pages are scoped by the index record. Only accepted batches
 * advance the cursor. Reading a later batch never scans earlier vector rows. */
export function preparePlan(artifacts: ArtifactStore, blocks: IndexBlock[]) {
  if (!blocks.length) throw new HoraeError('EMPTY_SEMANTIC_INDEX', 'No non-blank source blocks');
  // Keep the completed manifest below the 64 MiB artifact ceiling, including all row hashes.
  if (blocks.length > 131072)
    throw new HoraeError(
      'SEMANTIC_INDEX_CAPACITY',
      'The semantic manifest would exceed its capacity',
    );
  const planPages: string[] = [];
  for (let start = 0; start < blocks.length; start += pageSize) {
    const rows = blocks
      .slice(start, start + pageSize)
      .map(({ blockId, artifactHash, contentHash, offsetBytes, lengthBytes }) => ({
        blockId,
        artifactHash,
        contentHash,
        offsetBytes,
        lengthBytes,
      }));
    planPages.push(artifacts.put(canonicalJson(rows)).hash);
  }
  return { planPages, blocks: blocks.length, cursor: 0 };
}
function readPage(artifacts: ArtifactStore, index: SemanticIndex, page: number): IndexBlock[] {
  const hash = index.planPages[page];
  if (!hash) invalid();
  const rows = JSON.parse(artifacts.read(hash, 128 * 1024).toString('utf8')) as IndexBlock[];
  if (rows.length !== Math.min(pageSize, index.blocks - page * pageSize)) invalid();
  return rows;
}
export function nextPlanBatch(artifacts: ArtifactStore, index: SemanticIndex, size: number) {
  if (index.cursor === index.blocks) return [];
  const at = Math.floor(index.cursor / pageSize);
  const offset = index.cursor % pageSize;
  const batch = readPage(artifacts, index, at).slice(offset, offset + size);
  if (batch.length < size && index.cursor + batch.length < index.blocks)
    batch.push(...readPage(artifacts, index, at + 1).slice(0, size - batch.length));
  return batch;
}

export function readVector(artifacts: ArtifactStore, hash: string, width: number): number[] {
  const values = JSON.parse(artifacts.read(hash, 256 * 1024).toString('utf8'));
  if (!Array.isArray(values) || values.length !== width || !values.every(Number.isFinite))
    invalid();
  return values;
}

/** Store the source vectors as evidence. A bounded exact Float64 projection
 * avoids parsing thousands of independent JSON files on every subsequent query. */
export function publishVectors(store: Store, artifacts: ArtifactStore, index: SemanticIndex) {
  const { dimensions } = index.embedding;
  const bytesPerVector = dimensions * 8;
  const blocks: Indexed[] = [],
    packed: string[] = [];
  for (let page = 0; page < index.planPages.length; page++) {
    const rows = readPage(artifacts, index, page);
    // packed[n] must correspond to planPages[n]. Count all preceding rows so a
    // short final page cannot jump over an earlier page that exceeded the budget.
    const buffer =
      (blocks.length + rows.length) * bytesPerVector <= packedBudget
        ? Buffer.alloc(rows.length * bytesPerVector)
        : null;
    for (const [j, block] of rows.entries()) {
      const id = digest([index.id, block.blockId]);
      const saved = store.getRecord<{ blockId: string; indexId: string; vectorHash: string }>(
        'context-semantic-vector',
        id,
      );
      if (saved?.indexId !== index.id || saved.blockId !== block.blockId) invalid();
      const values = readVector(artifacts, saved.vectorHash, dimensions);
      if (buffer)
        for (let k = 0; k < dimensions; k++)
          buffer.writeDoubleLE(values[k]!, (j * dimensions + k) * 8);
      blocks.push({ ...block, vectorHash: saved.vectorHash });
    }
    if (buffer) packed.push(artifacts.put(buffer).hash);
  }
  if (blocks.length !== index.blocks || index.cursor !== index.blocks) invalid();
  const manifest: Manifest = {
    indexId: index.id,
    generationHash: index.generationHash,
    model: index.modelBinding,
    embedding: index.embedding,
    blocks,
    packed,
  };
  index.manifestHash = artifacts.put(canonicalJson(manifest)).hash;
  index.status = 'READY';
  index.completedAt = Date.now();
  store.putRecord('context-semantic-index', index.id, index);
}

export function acceptVectors(
  store: Store,
  artifacts: ArtifactStore,
  index: SemanticIndex,
  auxiliary: Pick<ContextAuxiliary, 'request' | 'metadata'>,
  operationId: string,
  vectors: number[][],
) {
  if (index.completedOperations?.includes(operationId)) return;
  const { blockIds, inputBytes } = auxiliary.metadata;
  const expected = nextPlanBatch(artifacts, index, vectors.length);
  const inputs = auxiliary.request.embedding!.input;
  if (
    index.status !== 'BUILDING' ||
    !vectors.length ||
    expected.length !== vectors.length ||
    vectors.some((v) => v.length !== index.embedding.dimensions || !v.every(Number.isFinite)) ||
    inputs.length !== vectors.length ||
    inputBytes !== inputs.reduce((sum, text) => sum + Buffer.byteLength(text), 0) ||
    blockIds.length !== vectors.length ||
    expected.some(
      (b, i) =>
        b.blockId !== blockIds[i] ||
        b.contentHash !== createHash('sha256').update(inputs[i]!).digest('hex'),
    )
  )
    invalid();
  for (const [i, block] of expected.entries()) {
    const id = digest([index.id, block.blockId]);
    store.putRecord('context-semantic-vector', id, {
      id,
      indexId: index.id,
      blockId: block.blockId,
      vectorHash: artifacts.put(canonicalJson(vectors[i])).hash,
      operationId,
    });
  }
  if (!index.calls.includes(operationId)) index.calls.push(operationId);
  (index.completedOperations ??= []).push(operationId);
  index.indexedBytes += inputBytes;
  index.cursor += expected.length;
  index.elapsedMs = Date.now() - index.startedAt;
  store.putRecord('context-semantic-index', index.id, index);
}

export function semanticScores(artifacts: ArtifactStore, index: SemanticIndex, query: number[]) {
  if (index.status !== 'READY' || !index.manifestHash) invalid();
  const manifest = JSON.parse(artifacts.read(index.manifestHash).toString('utf8')) as Manifest;
  if (
    manifest.indexId !== index.id ||
    manifest.generationHash !== index.generationHash ||
    canonicalJson(manifest.model) !== canonicalJson(index.modelBinding) ||
    canonicalJson(manifest.embedding) !== canonicalJson(index.embedding) ||
    manifest.blocks.length !== index.blocks ||
    query.length !== index.embedding.dimensions
  )
    invalid();
  const scores = new Map<string, number>();
  for (let at = 0; at < manifest.blocks.length; at += pageSize) {
    const rows = manifest.blocks.slice(at, at + pageSize);
    const packed = manifest.packed[at / pageSize];
    let bytes: Buffer | undefined;
    if (packed) {
      const size = rows.length * query.length * 8;
      try {
        bytes = artifacts.read(packed, size);
        if (bytes.length !== size) bytes = undefined;
      } catch {
        // This projection can be reconstructed exactly from the original vectors.
      }
    }
    for (const [i, row] of rows.entries()) {
      let score = 0;
      const values = bytes ? null : readVector(artifacts, row.vectorHash, query.length);
      for (let j = 0; j < query.length; j++) {
        const v = bytes ? bytes.readDoubleLE((i * query.length + j) * 8) : values![j]!;
        score += v * query[j]!;
      }
      if (!Number.isFinite(score) || scores.has(row.contentHash)) invalid();
      scores.set(row.contentHash, score);
    }
  }
  return scores;
}
