import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import childProcess from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  PROJECT_POLICY_VERSION,
  ProjectManifestSchema,
} from '../packages/contracts/src/project.js';
import {
  KnowledgeToolCallSchema,
  KNOWLEDGE_PROTOCOL,
  KNOWLEDGE_LIMITS,
} from '../packages/contracts/src/knowledge.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import {
  createKnowledgeGeneration,
  loadKnowledgeGeneration,
  validateKnowledgeResult,
} from '../packages/knowledge/src/corpus.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import {
  probeKnowledgeService,
  executeKnowledgeTool,
} from '../dist/packages/knowledge/src/broker.js';

const roots: string[] = [];
function setup() {
  const data = fs.mkdtempSync(join(tmpdir(), 'horae-knowledge-mcp-test-'));
  roots.push(data);
  const store = new ArtifactStore(data),
    text =
      '# Long research\n周期约束保留与 memory preservation.\n' + 'A deep proof step.\n'.repeat(400),
    doc = store.put(text);
  const manifest = ProjectManifestSchema.parse({
    version: 1,
    kind: 'project-snapshot',
    policyVersion: PROJECT_POLICY_VERSION,
    createdAt: new Date().toISOString(),
    consistency: 'per-file-capture',
    entries: [{ path: 'research.md', artifactHash: doc.hash, size: doc.size }],
    totalBytes: doc.size,
    excludedCount: 0,
    partial: false,
    exclusions: [],
  });
  const summary = createKnowledgeGeneration(
    data,
    {
      id: randomUUID(),
      label: 'Source',
      manifestHash: store.put(canonicalJson(manifest)).hash,
      createdAt: manifest.createdAt,
      fileCount: 1,
      totalBytes: doc.size,
      excludedCount: 0,
      partial: false,
      policyVersion: PROJECT_POLICY_VERSION,
    },
    { id: randomUUID(), label: 'Research' },
  );
  const binding = {
    collectionId: summary.id,
    generationHash: summary.generationHash,
    catalogHash: getExpectedKnowledgeCatalog().catalogHash,
  };
  return { data, text, summary, binding };
}
function rawService(data: string, generationHash: string, legacy = false) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      resolve('dist/packages/knowledge/src/server.js'),
      '--artifacts',
      join(data, 'artifacts'),
      '--generation',
      generationHash,
    ],
    stderr: 'pipe',
    maxBufferSize: KNOWLEDGE_LIMITS.transportBytes,
  });
  transport.stderr?.on('data', () => {});
  const client = new Client(
    { name: 'horae-contract-test', version: '1.0.0' },
    {
      capabilities: {},
      versionNegotiation: { mode: legacy ? 'legacy' : { pin: KNOWLEDGE_PROTOCOL } },
      inputRequired: { autoFulfill: false },
    },
  );
  return { client, transport };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-knowledge-mcp-test-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('official MCP SDK real stdio knowledge service', () => {
  it('launches a fixed executable with scrubbed environment and confirms child exit before success', async () => {
    const { data, summary } = setup(),
      spawns = vi.spyOn(childProcess, 'spawn');
    const before = process.env.HORAE_MCP_TEST_SECRET;
    process.env.HORAE_MCP_TEST_SECRET = 'MUST_NOT_REACH_KNOWLEDGE_SERVICE';
    try {
      await probeKnowledgeService(data, summary.generationHash);
      expect(spawns).toHaveBeenCalledTimes(1);
      const invocation = spawns.mock.calls[0]!,
        options = invocation[2];
      expect(invocation[0]).toBe(process.execPath);
      expect(invocation[1]).toEqual([
        resolve('dist/packages/knowledge/src/server.js'),
        '--artifacts',
        join(data, 'artifacts'),
        '--generation',
        summary.generationHash,
      ]);
      expect(options?.shell).toBe(false);
      expect(options?.env).not.toHaveProperty('HORAE_MCP_TEST_SECRET');
      expect(options?.env?.PATH).toBe('');
      expect(options?.env?.USERPROFILE ?? '').toBe('');
      expect(options?.env).not.toHaveProperty('NODE_OPTIONS');
      const child = spawns.mock.results[0]!.value as childProcess.ChildProcess;
      expect(child.pid).toBeGreaterThan(0);
      expect(() => process.kill(child.pid!, 0)).toThrow();
    } finally {
      if (before === undefined) delete process.env.HORAE_MCP_TEST_SECRET;
      else process.env.HORAE_MCP_TEST_SECRET = before;
    }
  });
  it('discovers exactly the pinned tools and searches/reads bounded source pages through a real child', async () => {
    const { data, text, summary, binding } = setup();
    expect(await probeKnowledgeService(data, summary.generationHash)).toEqual(
      getExpectedKnowledgeCatalog(),
    );
    const search = KnowledgeToolCallSchema.parse({
        name: 'knowledge.search',
        arguments: { query: '约束 memory' },
      }),
      result = await executeKnowledgeTool(data, binding, search);
    expect(result.payload).toMatchObject({ kind: 'search', totalMatches: 1 });
    expect(validateKnowledgeResult(data, binding, search, result)).toEqual(result);
    const documentId = result.sourceRefs[0]!.documentId,
      first = await executeKnowledgeTool(
        data,
        binding,
        KnowledgeToolCallSchema.parse({
          name: 'knowledge.read',
          arguments: { documentId, maxBytes: 4096 },
        }),
      );
    expect(first.truncated).toBe(true);
    expect(first.nextOffsetBytes).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(32768);
    const second = await executeKnowledgeTool(
      data,
      binding,
      KnowledgeToolCallSchema.parse({
        name: 'knowledge.read',
        arguments: { documentId, offsetBytes: first.nextOffsetBytes, maxBytes: 4096 },
      }),
    );
    expect(second.truncated).toBe(false);
    if (first.payload.kind !== 'read' || second.payload.kind !== 'read')
      throw new Error('EXPECTED_READ');
    expect(first.payload.content + second.payload.content).toBe(text);
  });
  it('rejects collection mismatch and exact-catalog drift instead of releasing a widened tool', async () => {
    const { data, binding } = setup(),
      call = KnowledgeToolCallSchema.parse({
        name: 'knowledge.search',
        arguments: { query: 'memory' },
      });
    await expect(
      executeKnowledgeTool(data, { ...binding, collectionId: 'another' }, call),
    ).rejects.toThrow('KNOWLEDGE_COLLECTION_MISMATCH');
    await expect(
      executeKnowledgeTool(data, { ...binding, catalogHash: '0'.repeat(64) }, call),
    ).rejects.toThrow('KNOWLEDGE_CATALOG_MISMATCH');
  });
  it('supports cancellation before and during connection, with bounded cleanup', async () => {
    const { data, summary } = setup(),
      cancelled = new AbortController();
    cancelled.abort(new Error('USER_CANCELLED'));
    await expect(
      probeKnowledgeService(data, summary.generationHash, { signal: cancelled.signal }),
    ).rejects.toThrow('USER_CANCELLED');
    const during = new AbortController(),
      pending = probeKnowledgeService(data, summary.generationHash, { signal: during.signal });
    setTimeout(() => during.abort(new Error('USER_CANCELLED')), 1);
    await expect(pending).rejects.toThrow();
  });
  it('retains the spawned process identity when cancellation races startup completion', async () => {
    const { data, summary } = setup(),
      cancelled = new AbortController(),
      spawns = vi.spyOn(childProcess, 'spawn'),
      start = StdioClientTransport.prototype.start,
      kill = process.kill.bind(process);
    // Keep the real start acknowledgement pending after the child exists, so
    // abort clears the SDK's current PID before the broker's start resolves.
    vi.spyOn(StdioClientTransport.prototype, 'start').mockImplementation(async function () {
      await start.call(this);
      await new Promise((done) => setTimeout(done, 80));
    });
    const processCheck = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      const child = spawns.mock.results[0]?.value as childProcess.ChildProcess | undefined;
      // Inject an OS that cannot yet confirm exit. This must not be reported as
      // ordinary request cancellation with silently skipped process cleanup.
      if (child?.pid === pid && signal === 0) return true;
      return kill(pid, signal);
    });
    try {
      const pending = probeKnowledgeService(data, summary.generationHash, {
        signal: cancelled.signal,
      });
      setTimeout(() => cancelled.abort(new Error('USER_CANCELLED')), 10);
      await expect(pending).rejects.toThrow('KNOWLEDGE_PROCESS_CLOSE_UNCONFIRMED');
    } finally {
      processCheck.mockRestore();
    }
    const child = spawns.mock.results[0]!.value as childProcess.ChildProcess;
    expect(child.pid).toBeGreaterThan(0);
    expect(() => kill(child.pid!, 0)).toThrow();
  });
  it('refuses the legacy initialize protocol and serves no implicit version fallback', async () => {
    const { data, summary } = setup(),
      { client, transport } = rawService(data, summary.generationHash, true);
    try {
      await expect(
        client.connect(transport, { timeout: 3000, maxTotalTimeout: 3000 }),
      ).rejects.toThrow();
    } finally {
      await client.close();
    }
  });
  it('answers modern wire messages with explicit complete results and validates tool arguments', async () => {
    const { data, summary } = setup(),
      { client, transport } = rawService(data, summary.generationHash);
    try {
      await client.connect(transport, { timeout: 5000 });
      const wire: unknown[] = [];
      const receive = transport.onmessage;
      transport.onmessage = (message) => {
        wire.push(message);
        receive?.(message);
      };
      const listed = await client.listTools();
      expect(
        wire.some(
          (message) =>
            (message as { result?: { resultType?: string } }).result?.resultType === 'complete',
        ),
      ).toBe(true);
      expect(listed.resultType).toBeUndefined(); // SDK app types deliberately strip wire-only fields.
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        'knowledge.read',
        'knowledge.search',
      ]);
      const generation = loadKnowledgeGeneration(data, summary.generationHash),
        result = await client.callTool({
          name: 'knowledge.read',
          arguments: { documentId: generation.documents[0]!.id, maxBytes: 4 },
        });
      expect(
        wire.filter(
          (message) =>
            (message as { result?: { resultType?: string } }).result?.resultType === 'complete',
        ),
      ).toHaveLength(2);
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        generationHash: summary.generationHash,
        collectionId: summary.id,
      });
      const malformed = await client.callTool({
        name: 'knowledge.search',
        arguments: { query: 'memory', root: 'C:\\' },
      });
      expect(malformed.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
  it('closes oversized inbound frames without treating their content as instructions', async () => {
    const { data, summary } = setup(),
      { client, transport } = rawService(data, summary.generationHash);
    try {
      await client.connect(transport, { timeout: 5000 });
      await expect(
        client.callTool(
          {
            name: 'knowledge.search',
            arguments: { query: 'x'.repeat(KNOWLEDGE_LIMITS.transportBytes + 1) },
          },
          { timeout: 3000, maxTotalTimeout: 3000 },
        ),
      ).rejects.toThrow();
    } finally {
      await client.close();
    }
  });
});
