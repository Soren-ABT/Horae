import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  ExecutionRequestSchema,
  ArtifactExecutionEnvironmentSchema,
} from '../packages/contracts/src/execution.js';
import { ArtifactStore, withOfflineMaintenance } from '../packages/storage/src/index.js';
import {
  executeProjectTool,
  importProjectSnapshot,
  loadProjectManifest,
} from '../packages/projects/src/index.js';
import {
  addWorkspaceRoot,
  createWorkspaceRevision,
  executeWorkspaceTool,
  loadWorkspaceRevision,
  materializeWorkspaceRevision,
  readWorkspaceFile,
  revertWorkspaceRevision,
  syncWorkspaceFromDisk,
} from '../packages/workspaces/src/index.js';
import { prepareExecution } from '../packages/execution/src/index.js';
import {
  CONTROL_HASH,
  collectArtifactStream,
  collectLogArtifacts,
} from '../packages/execution/src/artifact-profile.js';
import { captureDocumentOriginal } from '../packages/documents/src/capture.js';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-temporary-producers-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    await new Promise<void>((resolveWait) => setImmediate(resolveWait));
    await import('node:fs/promises').then((fs) =>
      fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    );
  }
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-temporary-producers-'));
  directories.push(directory);
  const data = join(directory, 'data'),
    source = join(directory, 'source');
  mkdirSync(source);
  writeFileSync(join(source, 'source.txt'), 'original\n');
  const artifacts = new ArtifactStore(data),
    text = artifacts.put('original\n');
  const createdAt = '2026-11-01T00:00:00.000Z';
  const manifest = {
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt,
    consistency: 'per-file-capture',
    entries: [{ path: 'source.txt', artifactHash: text.hash, size: text.size }],
    totalBytes: text.size,
    excludedCount: 0,
    partial: false,
    exclusions: [],
  };
  const summary = {
    id: 'source',
    label: 'Source',
    manifestHash: artifacts.put(canonicalJson(manifest)).hash,
    createdAt,
    fileCount: 1,
    totalBytes: text.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1' as const,
  };
  artifacts.close();
  return { directory, data, source, summary, text };
}
const available = (data: string) => withOfflineMaintenance(data, () => true);
describe('temporary project, workspace, execution and document producers', () => {
  it('releases readers and workspace publishers through success, early conflict and no-change sync', async () => {
    const f = fixture(),
      root = createWorkspaceRevision(f.data, 'workspace', f.summary, f.source);
    expect(await available(f.data)).toBe(true);
    expect(loadProjectManifest(f.data, f.summary).entries).toHaveLength(1);
    expect(
      executeProjectTool(f.data, f.summary, {
        name: 'project.list',
        arguments: { cursor: 0, limit: 10 },
      }).status,
    ).toBe('OK');
    expect(loadWorkspaceRevision(f.data, root.revisionHash).sequence).toBe(0);
    expect(
      readWorkspaceFile(f.data, root.revisionHash, {
        path: 'source.txt',
        side: 'BASE',
        offsetBytes: 0,
        maxBytes: 32,
      }).text,
    ).toBe('original\n');
    expect(await available(f.data)).toBe(true);
    const call = {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: root.revisionHash,
        edits: [
          { op: 'write', path: 'source.txt', expectedHash: f.text.hash, content: 'changed\n' },
        ],
      },
    };
    const edited = executeWorkspaceTool(f.data, root.revisionHash, call);
    expect(edited.status).toBe('OK');
    if (edited.payload.kind !== 'edit') throw new Error('EXPECTED_EDIT');
    const next = edited.payload.nextRevisionHash;
    expect(await available(f.data)).toBe(true);
    expect(
      executeWorkspaceTool(f.data, next, {
        ...call,
        arguments: { ...call.arguments, expectedRevisionHash: next },
      }).status,
    ).toBe('CONFLICT');
    expect(await available(f.data)).toBe(true);
    materializeWorkspaceRevision(f.data, root.revisionHash, next);
    expect(await available(f.data)).toBe(true);
    expect(syncWorkspaceFromDisk(f.data, next)).toBeNull();
    expect(await available(f.data)).toBe(true);
    writeFileSync(join(f.source, 'source.txt'), 'external\n');
    expect(syncWorkspaceFromDisk(f.data, next)?.revision.sequence).toBe(2);
    expect(await available(f.data)).toBe(true);
    expect(revertWorkspaceRevision(f.data, next, root.revisionHash).revision.sequence).toBe(2);
    expect(await available(f.data)).toBe(true);
    const other = join(f.directory, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'second.txt'), 'second');
    expect(addWorkspaceRoot(f.data, next, other).revision.sequence).toBe(2);
    expect(await available(f.data)).toBe(true);
  });
  it('releases archive and collector publishers after success and partial-stream validation failure', async () => {
    const f = fixture(),
      root = createWorkspaceRevision(f.data, 'workspace', f.summary);
    const request = ExecutionRequestSchema.parse({
      jobId: 'job',
      taskId: 'task',
      operationId: 'operation',
      workspaceRevisionHash: root.revisionHash,
      argv: ['/usr/local/bin/node', 'source.txt'],
      timeoutMs: 10000,
      outputLimitBytes: 1024,
    });
    const prepared = prepareExecution(f.data, request);
    expect(await available(f.data)).toBe(true);
    const environment = ArtifactExecutionEnvironmentSchema.parse({
      id: 'node-offline-artifacts-v2',
      revision: 1,
      profile: 'node-offline-artifacts-v2',
      imageDigest: 'sha256:' + 'c'.repeat(64),
      imageId: 'sha256:' + 'c'.repeat(64),
      controlHash: CONTROL_HASH,
      baseImages: [
        'library/node@sha256:' + 'd'.repeat(64),
        'library/python@sha256:' + 'e'.repeat(64),
      ],
    });
    const artifactPrepared = prepareExecution(f.data, request, environment);
    const log = (stream: string) => ({
      kind: 'log',
      stream,
      data: '',
      size: 0,
      hash: createHash('sha256').update('').digest('hex'),
      truncated: false,
    });
    const wire = (rows: unknown[]) =>
      Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const identity = { containerId: 'a'.repeat(64), userExecId: 'b'.repeat(64), exitCode: 0 };
    expect(
      collectArtifactStream(
        f.data,
        artifactPrepared,
        identity,
        wire([log('stdout'), log('stderr'), { kind: 'end', totalBytes: 0 }]),
      ).completeness,
    ).toBe('OUTPUTS_VERIFIED');
    expect(await available(f.data)).toBe(true);
    expect(() =>
      collectArtifactStream(
        f.data,
        artifactPrepared,
        identity,
        wire([log('stdout'), log('stdout')]),
      ),
    ).toThrow('OUTPUT_DUPLICATE_LOG');
    expect(await available(f.data)).toBe(true);
    // Intentionally invalid observation fails after both log puts, exercising finally.
    expect(() =>
      collectLogArtifacts(
        f.data,
        { stdout: Buffer.from('out'), stderr: Buffer.from('err'), truncated: false },
        {} as never,
      ),
    ).toThrow();
    expect(await available(f.data)).toBe(true);
    const reader = new ArtifactStore(f.data, { readOnly: true });
    unlinkSync(reader.pathFor(f.text.hash));
    expect(() => prepareExecution(f.data, request)).toThrow();
    expect(await available(f.data)).toBe(true);
  });
  it.skipIf(process.platform !== 'win32')(
    'releases native project import and original capture publishers, including runtime-root rejection',
    async () => {
      const f = fixture();
      expect((await importProjectSnapshot(f.data, f.source)).summary.fileCount).toBe(1);
      expect(await available(f.data)).toBe(true);
      await expect(importProjectSnapshot(f.data, f.data)).rejects.toThrow('RUNTIME_PROJECT_ROOT');
      expect(await available(f.data)).toBe(true);
      const captured = await captureDocumentOriginal(f.data, join(f.source, 'source.txt'));
      expect(captured.originalHash).toBe(f.text.hash);
      expect(await available(f.data)).toBe(true);
      await expect(
        captureDocumentOriginal(f.data, join(f.source, 'source.txt'), { maxBytes: 1 }),
      ).rejects.toThrow('DOCUMENT_ORIGINAL_SIZE_LIMIT');
      expect(await available(f.data)).toBe(true);
    },
  );
});
