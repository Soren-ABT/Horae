import { createHash } from 'node:crypto';
import { HoraeError, canonicalJson } from '../../contracts/src/index.js';
import { UserToolReceiptSchema, type UserToolRequest } from '../../contracts/src/user-task.js';
import {
  ProjectToolResultSchema,
  projectToolBounds,
  type ProjectSnapshotSummary,
  type ProjectManifest,
  type ProjectEntry,
  type ProjectToolResult,
} from '../../contracts/src/project.js';
import {
  WorkspaceToolResultSchema,
  type WorkspaceToolCall,
  type WorkspaceRevision,
  type WorkspaceToolResult,
} from '../../contracts/src/workspace.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { editedContent, workspaceToolBounds } from '../../workspaces/src/index.js';
import type { z } from 'zod';

export type SnapshotToolReceipt = Extract<
  z.infer<typeof UserToolReceiptSchema>,
  { snapshotId: string }
>;
export type SnapshotToolResult = ProjectToolResult | WorkspaceToolResult;
export interface SnapshotProofReads {
  summary(snapshotId: string): ProjectSnapshotSummary;
  manifest(summary: ProjectSnapshotSummary): ProjectManifest;
  revision(hash: string): WorkspaceRevision;
}
export interface ValidatedSnapshotResult {
  readonly bytes: Buffer;
  readonly result: SnapshotToolResult;
  readonly nextRevision: WorkspaceRevision | null;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Frozen project/workspace evidence validation only. No authority writes or materialization. */
export class SnapshotToolProofs {
  constructor(
    private artifacts: Pick<ArtifactStore, 'read'>,
    private dataDir: string,
    private read: SnapshotProofReads,
  ) {}
  receipt(request: UserToolRequest, receiptHash: string): SnapshotToolReceipt {
    const receiptBytes = this.artifacts.read(receiptHash);
    if (receiptBytes.length > 8192)
      fail('INVALID_TOOL_RECEIPT', 'Tool receipt envelope is too large');
    const receipt = UserToolReceiptSchema.parse(JSON.parse(receiptBytes.toString('utf8')));
    if (!('snapshotId' in receipt))
      fail('TOOL_RECEIPT_MISMATCH', 'Browser receipt cannot settle a project tool');
    if (
      receipt.requestId !== request.id ||
      receipt.attemptId !== request.attemptId ||
      receipt.argsHash !== request.argsHash ||
      receipt.snapshotId !== request.snapshotId ||
      receipt.manifestHash !== request.manifestHash ||
      (request.workspaceId
        ? receipt.executorVersion !== 'workspace-v1' ||
          receipt.workspaceId !== request.workspaceId ||
          receipt.revisionHash !== request.revisionHash
        : receipt.executorVersion !== 'project-readonly-v1')
    )
      fail('TOOL_RECEIPT_MISMATCH', 'Receipt does not match the dispatched tool attempt');
    return receipt;
  }

  result(request: UserToolRequest, receipt: SnapshotToolReceipt): ValidatedSnapshotResult {
    const bytes = this.artifacts.read(receipt.resultArtifactHash),
      result = (request.workspaceId ? WorkspaceToolResultSchema : ProjectToolResultSchema).parse(
        JSON.parse(bytes.toString('utf8')),
      );
    if (
      bytes.length > 32768 ||
      (result.payload.kind === 'error' && result.payload.userFeedback !== undefined) ||
      result.snapshotId !== request.snapshotId ||
      result.manifestHash !== request.manifestHash ||
      (request.workspaceId &&
        (!('workspaceId' in result) ||
          result.workspaceId !== request.workspaceId ||
          result.revisionHash !== request.revisionHash)) ||
      (request.state !== 'STALE' && result.scannedBytes > request.scannedBytesReserved)
    )
      fail('INVALID_TOOL_RECEIPT', 'Result exceeds or differs from its frozen allocation');
    const summary = request.workspaceId
        ? this.read.revision(request.revisionHash!).project
        : this.read.summary(request.snapshotId),
      manifest = this.read.manifest(summary),
      entries = new Map(manifest.entries.map((entry) => [entry.path, entry]));
    const bounds = request.workspaceId
      ? workspaceToolBounds(this.dataDir, request.revisionHash!, request.call as WorkspaceToolCall)
      : {
          ...projectToolBounds(
            manifest,
            request.call as import('../../contracts/src/project.js').ProjectToolCall,
          ),
          maxWrittenBytes: 0,
        };
    if (result.scannedBytes > bounds.maxScannedBytes)
      fail('INVALID_TOOL_RECEIPT', 'Tool scan exceeds its immutable input bound');
    this.verifySources(request, result, entries);
    const nextRevision = this.verifyEdit(request, result, entries, bounds);
    return { bytes, result, nextRevision };
  }

  private verifySources(
    request: UserToolRequest,
    result: SnapshotToolResult,
    entries: Map<string, ProjectEntry>,
  ): void {
    for (const ref of result.sourceRefs) {
      const entry = entries.get(ref.path);
      if (
        !entry ||
        entry.artifactHash !== ref.artifactHash ||
        (ref.offsetBytes ?? 0) + (ref.lengthBytes ?? 0) > entry.size
      )
        fail('INVALID_TOOL_SOURCE', 'Tool result cites evidence outside the frozen snapshot');
    }
    if (result.payload.kind === 'read') {
      if (
        (request.call.name !== 'project.read' && request.call.name !== 'workspace.read') ||
        result.status !== 'OK' ||
        result.payload.path !== request.call.arguments.path ||
        result.payload.offsetBytes !== request.call.arguments.offsetBytes ||
        result.payload.bytesRead > request.call.arguments.maxBytes
      )
        fail('INVALID_TOOL_RECEIPT', 'Read result differs from its request');
      const { path, offsetBytes, bytesRead, text } = result.payload;
      const entry = entries.get(path);
      if (!entry) fail('INVALID_TOOL_SOURCE', 'Read target is absent from the snapshot');
      const [ref] = result.sourceRefs;
      const end = offsetBytes + bytesRead;
      const truncated = end < entry.size;
      const warmScan = Math.min(entry.size - offsetBytes, request.call.arguments.maxBytes + 1);
      if (
        !ref ||
        result.sourceRefs.length !== 1 ||
        ref.path !== path ||
        ref.offsetBytes !== offsetBytes ||
        ref.lengthBytes !== bytesRead ||
        Buffer.byteLength(text) !== bytesRead ||
        end > entry.size ||
        result.truncated !== truncated ||
        (truncated && !bytesRead) ||
        result.nextOffsetBytes !== (truncated ? end : null) ||
        (result.scannedBytes !== entry.size &&
          (!offsetBytes || result.scannedBytes !== warmScan)) ||
        (bytesRead === entry.size &&
          createHash('sha256').update(text).digest('hex') !== entry.artifactHash)
      )
        fail(
          'INVALID_TOOL_RECEIPT',
          'Read source, cursor or byte accounting differs from the snapshot',
        );
    } else if (result.payload.kind === 'list') {
      if (
        (request.call.name !== 'project.list' && request.call.name !== 'workspace.list') ||
        result.payload.entries.length > request.call.arguments.limit
      )
        fail('INVALID_TOOL_RECEIPT', 'List result differs from its request');
      for (const entry of result.payload.entries)
        if (
          !entries.has(entry.path) ||
          canonicalJson(entries.get(entry.path)) !== canonicalJson(entry)
        )
          fail('INVALID_TOOL_SOURCE', 'List result is not from the frozen manifest');
    } else if (result.payload.kind === 'search') {
      if (
        (request.call.name !== 'project.search' && request.call.name !== 'workspace.search') ||
        result.payload.matches.length > request.call.arguments.limit
      )
        fail('INVALID_TOOL_RECEIPT', 'Search result differs from its request');
      for (const match of result.payload.matches)
        if (entries.get(match.path)?.artifactHash !== match.artifactHash)
          fail('INVALID_TOOL_SOURCE', 'Search result is not from the frozen manifest');
    }
  }

  private verifyEdit(
    request: UserToolRequest,
    result: SnapshotToolResult,
    entries: Map<string, ProjectEntry>,
    bounds: { maxWrittenBytes: number },
  ): WorkspaceRevision | null {
    let nextRevision: WorkspaceRevision | null = null;
    if (result.payload.kind === 'edit') {
      if (
        request.call.name !== 'workspace.edit' ||
        result.status !== 'OK' ||
        !request.workspaceId ||
        request.call.arguments.expectedRevisionHash !== request.revisionHash
      )
        fail('INVALID_TOOL_RECEIPT', 'Edit receipt does not match an authorized edit');
      const editCall = request.call;
      const previous = this.read.revision(request.revisionHash!);
      nextRevision = this.read.revision(result.payload.nextRevisionHash);
      if (
        nextRevision.workspaceId !== request.workspaceId ||
        nextRevision.parentRevisionHash !== request.revisionHash ||
        nextRevision.sequence !== previous.sequence + 1 ||
        nextRevision.baseSnapshotId !== previous.baseSnapshotId ||
        nextRevision.baseManifestHash !== previous.baseManifestHash ||
        canonicalJson(nextRevision.changes) !== canonicalJson(result.payload.changes)
      )
        fail('INVALID_TOOL_RECEIPT', 'Edit revision is not the dispatched immutable child');
      const nextManifest = this.read.manifest(nextRevision.project);
      const nextEntries = new Map(nextManifest.entries.map((entry) => [entry.path, entry]));
      const changed = [...new Set([...entries.keys(), ...nextEntries.keys()])]
        .sort()
        .filter((path) => entries.get(path)?.artifactHash !== nextEntries.get(path)?.artifactHash)
        .map((path) => ({
          path,
          beforeHash: entries.get(path)?.artifactHash ?? null,
          afterHash: nextEntries.get(path)?.artifactHash ?? null,
        }));
      if (
        canonicalJson(changed) !== canonicalJson(nextRevision.changes) ||
        changed.some(
          (change) =>
            !editCall.arguments.edits.some(
              (edit) => edit.path === change.path && edit.expectedHash === change.beforeHash,
            ),
        )
      )
        fail('INVALID_TOOL_RECEIPT', 'Edit child changes differ from the released paths');
      let written = 0;
      let scanned = 0;
      for (const edit of editCall.arguments.edits) {
        if ((entries.get(edit.path)?.artifactHash ?? null) !== edit.expectedHash)
          fail('INVALID_TOOL_RECEIPT', 'Edit precondition mismatch');
        const original = edit.expectedHash ? this.artifacts.read(edit.expectedHash) : undefined;
        if (original && original.length !== entries.get(edit.path)?.size)
          fail('INVALID_TOOL_RECEIPT', 'Original file size differs');
        scanned += original?.length ?? 0;
        const candidate = editedContent(edit, original);
        if (!candidate.matched) fail('INVALID_TOOL_RECEIPT', 'Replacement is not unique');
        const expectedHash =
          candidate.bytes === null
            ? null
            : createHash('sha256').update(candidate.bytes).digest('hex');
        if ((nextEntries.get(edit.path)?.artifactHash ?? null) !== expectedHash)
          fail('INVALID_TOOL_RECEIPT', 'Changed file does not match requested edit');
        if (expectedHash) {
          const content = this.artifacts.read(expectedHash);
          if (content.length !== nextEntries.get(edit.path)?.size)
            fail('INVALID_TOOL_RECEIPT', 'Edited content size differs');
          written += content.length;
        }
      }
      if (written !== result.payload.writtenBytes || written > bounds.maxWrittenBytes)
        fail('INVALID_TOOL_RECEIPT', 'Written bytes differ from the immutable child');
      if (scanned !== result.scannedBytes)
        fail('INVALID_TOOL_RECEIPT', 'Scanned bytes differ from the original files');
    } else if (request.call.name === 'workspace.edit' && result.status === 'OK')
      fail('INVALID_TOOL_RECEIPT', 'Successful edit requires a child revision');
    return nextRevision;
  }
}
