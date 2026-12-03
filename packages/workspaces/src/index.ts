import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  PROJECT_LIMITS,
  ProjectManifestSchema,
  ProjectSnapshotSummarySchema,
  ProjectToolCallSchema,
  projectToolBounds,
  type ProjectManifest,
  type ProjectSnapshotSummary,
} from '../../contracts/src/project.js';
import {
  WORKSPACE_LIMITS,
  WORKSPACE_POLICY_VERSION,
  WorkspaceRevisionSchema,
  WorkspaceToolCallSchema,
  WorkspaceToolResultSchema,
  WorkspaceFileInputSchema,
  WorkspaceFilePageSchema,
  type WorkspaceRevision,
  type WorkspaceRoot,
  type WorkspaceToolCall,
  type WorkspaceToolResult,
  type WorkspaceChangesPage,
  type WorkspaceFilePage,
} from '../../contracts/src/workspace.js';
import {
  executeProjectTool,
  loadProjectManifest,
  projectPathExclusion,
} from '../../projects/src/index.js';
import { ArtifactStore } from '../../storage/src/index.js';
import { assertWorkspaceAncestor, namespace, diff, text, preserveFileStyle } from './manifest.js';

function rawRevision(artifacts: ArtifactStore, hash: string): WorkspaceRevision {
  return WorkspaceRevisionSchema.parse(JSON.parse(artifacts.read(hash).toString('utf8')));
}
/** Validates identity, content manifest and one exact parent transition; never follows source paths. */
export function loadWorkspaceRevision(dataDir: string, hash: string): WorkspaceRevision {
  const artifacts = new ArtifactStore(dataDir, { readOnly: true }),
    revision = rawRevision(artifacts, hash);
  const manifest = loadProjectManifest(dataDir, revision.project);
  namespace(manifest);
  if (revision.parentRevisionHash) {
    const parent = rawRevision(artifacts, revision.parentRevisionHash);
    if (
      parent.workspaceId !== revision.workspaceId ||
      parent.baseSnapshotId !== revision.baseSnapshotId ||
      parent.baseManifestHash !== revision.baseManifestHash ||
      parent.sequence + 1 !== revision.sequence ||
      parent.project.createdAt !== revision.project.createdAt ||
      parent.project.excludedCount !== revision.project.excludedCount ||
      parent.project.partial !== revision.project.partial
    )
      throw new Error('WORKSPACE_PARENT_MISMATCH');
    const parentManifest = loadProjectManifest(dataDir, parent.project);
    namespace(parentManifest);
    if (
      canonicalJson(diff(parentManifest, manifest)) !== canonicalJson(revision.changes) ||
      canonicalJson(parentManifest.exclusions) !== canonicalJson(manifest.exclusions)
    )
      throw new Error('WORKSPACE_TRANSITION_MISMATCH');
  }
  return revision;
}
/** Creates a deterministic immutable branch root. Registration and authoritative head CAS belong to the actor. */
export function createWorkspaceRevision(
  dataDir: string,
  workspaceId: string,
  input: ProjectSnapshotSummary,
  sourceRoot?: string,
  roots?: WorkspaceRoot[],
) {
  const summary = ProjectSnapshotSummarySchema.parse(input),
    manifest = loadProjectManifest(dataDir, summary);
  namespace(manifest);
  const revision = WorkspaceRevisionSchema.parse({
    version: 1,
    kind: 'workspace-revision',
    policyVersion: WORKSPACE_POLICY_VERSION,
    workspaceId,
    baseSnapshotId: summary.id,
    baseManifestHash: summary.manifestHash,
    parentRevisionHash: null,
    sequence: 0,
    project: { ...summary, id: workspaceId },
    ...(sourceRoot ? { sourceRoot } : {}),
    ...(roots?.length ? { roots } : {}),
    changes: [],
  });
  const artifacts = new ArtifactStore(dataDir);
  try {
    return { revisionHash: artifacts.put(canonicalJson(revision)).hash, revision };
  } finally {
    artifacts.close();
  }
}

export function workspaceToolBounds(
  dataDir: string,
  revisionHash: string,
  call: WorkspaceToolCall,
) {
  const revision = loadWorkspaceRevision(dataDir, revisionHash),
    manifest = loadProjectManifest(dataDir, revision.project);
  if (call.name !== 'workspace.edit') {
    const projectCall = ProjectToolCallSchema.parse({
      ...call,
      name: call.name.replace('workspace.', 'project.'),
    });
    return { ...projectToolBounds(manifest, projectCall), maxWrittenBytes: 0 };
  }
  const touched = new Set(call.arguments.edits.map((edit) => edit.path));
  return {
    maxScannedBytes: manifest.entries
      .filter((entry) => touched.has(entry.path))
      .reduce((sum, entry) => sum + entry.size, 0),
    maxResultBytes: PROJECT_LIMITS.resultBytes,
    maxWrittenBytes: WORKSPACE_LIMITS.writtenBytes,
  };
}
function failure(
  revision: WorkspaceRevision,
  revisionHash: string,
  status: WorkspaceToolResult['status'],
  code: string,
  scannedBytes = 0,
): WorkspaceToolResult {
  return WorkspaceToolResultSchema.parse({
    workspaceId: revision.workspaceId,
    revisionHash,
    snapshotId: revision.project.id,
    manifestHash: revision.project.manifestHash,
    status,
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
    sourceRefs: [],
    scannedBytes,
    payload: { kind: 'error', code, message: code },
  });
}

function resolveInside(root: string, path: string): string {
  const base = resolve(root),
    target = resolve(base, path),
    rel = relative(base, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('WORKSPACE_PATH_ESCAPE');
  return target;
}

function existingAncestor(path: string): string {
  let current = path;
  for (;;) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function canonical(path: string): string {
  // Native realpath also expands Windows 8.3 short names and canonical case.
  return realpathSync.native(path);
}

function assertParentInside(root: string, target: string): void {
  const realRoot = canonical(root),
    ancestor = existingAncestor(dirname(target)),
    realAncestor = canonical(ancestor),
    rel = relative(realRoot, realAncestor);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('WORKSPACE_PATH_ESCAPE');
}

interface DiskPlan {
  writes: Array<{ target: string; temp: string; bytes: Buffer }>;
  deletes: string[];
}

/**
 * Validate the real working tree before anything is published.
 *
 * The revision remains the authority for the edit log, but a direct workspace
 * must not overwrite a file the person changed after the model read it. Every
 * target is therefore checked against the exact artifact hash the edit pinned.
 */
function workspaceTarget(
  sourceRoot: string,
  roots: readonly WorkspaceRoot[] | undefined,
  path: string,
): { root: string; path: string } {
  const slash = path.indexOf('/');
  if (slash < 0) return { root: sourceRoot, path };
  const alias = path.slice(0, slash),
    root = roots?.find((item) => item.alias === alias);
  if (!root) return { root: sourceRoot, path };
  const rest = path.slice(slash + 1);
  if (!rest) throw new Error('WORKSPACE_INVALID_ROOT_PATH');
  return { root: root.path, path: rest };
}

function planWorkspaceDisk(
  sourceRoot: string,
  roots: readonly WorkspaceRoot[] | undefined,
  edits: readonly {
    path: string;
    op: 'create' | 'write' | 'replace' | 'delete';
    expectedHash: string | null;
  }[],
  pending: ReadonlyMap<string, Buffer>,
): DiskPlan {
  const plan: DiskPlan = { writes: [], deletes: [] },
    canonicalRoots = new Map<string, string>();
  const realRoot = (root: string): string => {
    let cached = canonicalRoots.get(root);
    if (cached) return cached;
    let info;
    try {
      info = statSync(root);
    } catch {
      throw new Error('WORKSPACE_SOURCE_MISSING');
    }
    if (!info.isDirectory()) throw new Error('WORKSPACE_SOURCE_MISSING');
    cached = canonical(root);
    canonicalRoots.set(root, cached);
    return cached;
  };
  for (const edit of edits) {
    const mapped = workspaceTarget(sourceRoot, roots, edit.path),
      canonicalTargetRoot = realRoot(mapped.root),
      target = resolveInside(mapped.root, mapped.path);
    assertParentInside(mapped.root, target);
    let stat;
    try {
      stat = lstatSync(target);
    } catch {
      stat = null;
    }
    if (stat?.isSymbolicLink()) throw new Error('WORKSPACE_DISK_SYMLINK');
    if (stat) {
      // Resolve the target itself too; an intermediate link may point outside.
      const realTarget = canonical(target),
        rel = relative(canonicalTargetRoot, realTarget);
      if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('WORKSPACE_PATH_ESCAPE');
    }
    if (edit.op === 'create') {
      if (stat) throw new Error('WORKSPACE_DISK_CONFLICT');
    } else {
      if (!stat || !stat.isFile()) throw new Error('WORKSPACE_DISK_CONFLICT');
      const current = readFileSync(target),
        hash = createHash('sha256').update(current).digest('hex');
      if (hash !== edit.expectedHash) throw new Error('WORKSPACE_DISK_CONFLICT');
    }
    if (edit.op === 'delete') {
      plan.deletes.push(target);
      continue;
    }
    const bytes = pending.get(edit.path);
    if (!bytes) throw new Error('WORKSPACE_DISK_CONFLICT');
    plan.writes.push({ target, temp: target + '.horae-' + randomUUID() + '.tmp', bytes });
  }
  return plan;
}

/** Stage every file first, then rename, so a failure leaves the old names intact. */
function commitWorkspaceDisk(plan: DiskPlan): void {
  try {
    for (const write of plan.writes) {
      mkdirSync(dirname(write.target), { recursive: true });
      writeFileSync(write.temp, write.bytes, { flag: 'wx' });
    }
    for (const write of plan.writes) renameSync(write.temp, write.target);
    for (const target of plan.deletes) rmSync(target, { force: true });
  } catch (error) {
    for (const write of plan.writes)
      try {
        rmSync(write.temp, { force: true });
      } catch {
        /* The temp is already gone or was never created. */
      }
    throw error;
  }
}

function halfText(value: string): string {
  const bytes = Buffer.from(value, 'utf8');
  let end = Math.floor(bytes.length / 2);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return text(bytes.subarray(0, end));
}

function readWorkspaceTool(
  dataDir: string,
  revisionHash: string,
  revision: WorkspaceRevision,
  call: Exclude<WorkspaceToolCall, { name: 'workspace.edit' }>,
): WorkspaceToolResult {
  const projectCall = ProjectToolCallSchema.parse({
    ...call,
    name: call.name.replace('workspace.', 'project.'),
  });
  // Scan once. Any extra workspace framing is paid for by trimming this in-memory
  // result with an explicit continuation, never by silently rereading unmetered bytes.
  const result: WorkspaceToolResult = {
    ...executeProjectTool(dataDir, revision.project, projectCall),
    workspaceId: revision.workspaceId,
    revisionHash,
  };
  while (Buffer.byteLength(JSON.stringify(result)) > PROJECT_LIMITS.resultBytes) {
    result.truncated = true;
    if (result.payload.kind === 'read') {
      result.payload.text = halfText(result.payload.text);
      result.payload.bytesRead = Buffer.byteLength(result.payload.text);
      if (result.payload.bytesRead === 0)
        return failure(
          revision,
          revisionHash,
          'LIMIT_EXCEEDED',
          'WORKSPACE_RESULT_LIMIT',
          result.scannedBytes,
        );
      result.nextOffsetBytes = result.payload.offsetBytes + result.payload.bytesRead;
      result.sourceRefs[0]!.lengthBytes = result.payload.bytesRead;
    } else if (result.payload.kind === 'list' && projectCall.name === 'project.list') {
      result.payload.entries.pop();
      result.sourceRefs.pop();
      result.nextCursor = projectCall.arguments.cursor + result.payload.entries.length;
    } else if (result.payload.kind === 'search' && projectCall.name === 'project.search') {
      result.payload.matches.pop();
      result.sourceRefs.pop();
      result.nextCursor = projectCall.arguments.cursor + result.payload.matches.length;
    } else
      return failure(
        revision,
        revisionHash,
        'LIMIT_EXCEEDED',
        'WORKSPACE_RESULT_LIMIT',
        result.scannedBytes,
      );
  }
  return WorkspaceToolResultSchema.parse(result);
}

/** Executes only against immutable content artifacts. Success returns a candidate revision, never mutates the head. */
export function executeWorkspaceTool(
  dataDir: string,
  revisionHash: string,
  rawCall: unknown,
): WorkspaceToolResult {
  const revision = loadWorkspaceRevision(dataDir, revisionHash);
  const parsed = WorkspaceToolCallSchema.safeParse(rawCall);
  if (!parsed.success)
    return failure(revision, revisionHash, 'INVALID_REQUEST', 'INVALID_WORKSPACE_CALL');
  const call = parsed.data;
  if (Buffer.byteLength(JSON.stringify(call)) > WORKSPACE_LIMITS.callBytes)
    return failure(revision, revisionHash, 'LIMIT_EXCEEDED', 'WORKSPACE_CALL_LIMIT');
  if (call.name !== 'workspace.edit')
    return readWorkspaceTool(dataDir, revisionHash, revision, call);
  if (call.arguments.expectedRevisionHash !== revisionHash)
    return failure(revision, revisionHash, 'CONFLICT', 'WORKSPACE_REVISION_CONFLICT');
  if (revision.sequence >= WORKSPACE_LIMITS.revisions)
    return failure(revision, revisionHash, 'LIMIT_EXCEEDED', 'WORKSPACE_REVISION_LIMIT');
  const manifest = loadProjectManifest(dataDir, revision.project);
  const files = new Map(manifest.entries.map((entry) => [entry.path, { ...entry }]));
  const artifacts = new ArtifactStore(dataDir),
    pending = new Map<string, Buffer>();
  try {
    let scannedBytes = 0,
      writtenBytes = 0;
    for (const edit of call.arguments.edits) {
      if (projectPathExclusion(edit.path))
        return failure(
          revision,
          revisionHash,
          'INVALID_REQUEST',
          'WORKSPACE_EXCLUDED_PATH',
          scannedBytes,
        );
      const old = files.get(edit.path);
      if ((old?.artifactHash ?? null) !== edit.expectedHash || (edit.op !== 'create' && !old))
        return failure(revision, revisionHash, 'CONFLICT', 'WORKSPACE_FILE_CONFLICT', scannedBytes);
      let oldText: string | undefined, oldContent: Buffer | undefined;
      if (old) {
        const content = artifacts.read(old.artifactHash);
        if (content.length !== old.size) throw new Error('WORKSPACE_ENTRY_SIZE_MISMATCH');
        oldContent = content;
        // A BOM is presentation, not the text being replaced; re-attach it on output.
        oldText = text(content).replace(/^\uFEFF/, '');
        scannedBytes += content.length;
      }
      if (edit.op === 'delete') {
        files.delete(edit.path);
        continue;
      }
      let content: string;
      if (edit.op === 'replace') {
        const at = oldText!.indexOf(edit.oldText);
        // Count overlapping matches too; ambiguous replacements never silently pick the first.
        if (at < 0 || oldText!.indexOf(edit.oldText, at + 1) >= 0)
          return failure(
            revision,
            revisionHash,
            'CONFLICT',
            'WORKSPACE_REPLACE_NOT_UNIQUE',
            scannedBytes,
          );
        content = oldText!.slice(0, at) + edit.newText + oldText!.slice(at + edit.oldText.length);
      } else content = edit.content;
      const bytes = oldContent
        ? preserveFileStyle(Buffer.from(content, 'utf8'), oldContent)
        : Buffer.from(content, 'utf8');
      writtenBytes += bytes.length;
      if (bytes.length > PROJECT_LIMITS.fileBytes || writtenBytes > WORKSPACE_LIMITS.writtenBytes)
        return failure(
          revision,
          revisionHash,
          'LIMIT_EXCEEDED',
          'WORKSPACE_WRITE_LIMIT',
          scannedBytes,
        );
      const artifactHash = createHash('sha256').update(bytes).digest('hex');
      files.set(edit.path, { path: edit.path, artifactHash, size: bytes.length });
      pending.set(edit.path, bytes);
    }
    const entries = [...files.values()].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (entries.length > PROJECT_LIMITS.files || totalBytes > PROJECT_LIMITS.totalBytes)
      return failure(
        revision,
        revisionHash,
        'LIMIT_EXCEEDED',
        'WORKSPACE_SIZE_LIMIT',
        scannedBytes,
      );
    if (new Set(entries.map((entry) => entry.path.toLowerCase())).size !== entries.length)
      return failure(revision, revisionHash, 'CONFLICT', 'WORKSPACE_PATH_COLLISION', scannedBytes);
    const nextManifest = ProjectManifestSchema.parse({ ...manifest, entries, totalBytes });
    try {
      namespace(nextManifest);
    } catch {
      return failure(revision, revisionHash, 'CONFLICT', 'WORKSPACE_PATH_COLLISION', scannedBytes);
    }
    const changes = diff(manifest, nextManifest);
    if (!changes.length)
      return failure(revision, revisionHash, 'CONFLICT', 'WORKSPACE_NO_CHANGE', scannedBytes);
    /*
     * A direct workspace mirrors this revision onto the project directory. Validate
     * every target first: after this point the edit is published, and a file the
     * person changed underneath the model must stop the batch instead of being
     * silently overwritten.
     */
    if (revision.sourceRoot) {
      try {
        planWorkspaceDisk(revision.sourceRoot, revision.roots, call.arguments.edits, pending);
      } catch (error) {
        const code = error instanceof Error ? error.message : 'WORKSPACE_DISK_CONFLICT';
        return failure(
          revision,
          revisionHash,
          code === 'WORKSPACE_SOURCE_MISSING' || code === 'WORKSPACE_PATH_ESCAPE'
            ? 'ERROR'
            : 'CONFLICT',
          code,
          scannedBytes,
        );
      }
    }
    const manifestContent = canonicalJson(nextManifest);
    const manifestHash = createHash('sha256').update(manifestContent).digest('hex');
    const next = WorkspaceRevisionSchema.parse({
      ...revision,
      parentRevisionHash: revisionHash,
      sequence: revision.sequence + 1,
      project: { ...revision.project, manifestHash, fileCount: entries.length, totalBytes },
      changes,
    });
    const revisionContent = canonicalJson(next);
    const nextRevisionHash = createHash('sha256').update(revisionContent).digest('hex');
    const result: WorkspaceToolResult = {
      workspaceId: revision.workspaceId,
      revisionHash,
      snapshotId: revision.project.id,
      manifestHash: revision.project.manifestHash,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      sourceRefs: changes
        .filter((change) => change.beforeHash !== null)
        .map((change) => ({ path: change.path, artifactHash: change.beforeHash! })),
      scannedBytes,
      payload: { kind: 'edit', nextRevisionHash, changes, writtenBytes },
    };
    // Every old/new hash is already included in the complete edit change set. Omit
    // only the redundant read-style reference index if long paths exceed framing limits.
    if (Buffer.byteLength(JSON.stringify(result)) > PROJECT_LIMITS.resultBytes)
      result.sourceRefs = [];
    const checked = WorkspaceToolResultSchema.parse(result);
    // Publish only after the entire batch and result validate. A storage failure may
    // leave orphan blobs, but never a changed authoritative head or partial acceptance.
    for (const bytes of pending.values()) artifacts.put(bytes);
    artifacts.put(manifestContent);
    artifacts.put(revisionContent);
    return checked;
  } finally {
    artifacts.close();
  }
}

interface RootScan {
  entries: ProjectManifest['entries'];
  contents: Map<string, Buffer>;
  totalBytes: number;
}

function collectRoot(root: string, prefix: string, scan: RootScan): void {
  let info;
  try {
    info = statSync(root);
  } catch {
    throw new Error('WORKSPACE_SOURCE_MISSING');
  }
  if (!info.isDirectory()) throw new Error('WORKSPACE_SOURCE_MISSING');
  const walk = (directory: string, relativePath: string): void => {
    for (const name of readdirSync(directory)) {
      const path = relativePath ? `${relativePath}/${name}` : name;
      if (projectPathExclusion(path)) continue;
      const full = join(directory, name);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full, path);
        continue;
      }
      if (!stat.isFile() || stat.size > PROJECT_LIMITS.fileBytes) continue;
      if (
        scan.entries.length >= PROJECT_LIMITS.files ||
        scan.totalBytes + stat.size > PROJECT_LIMITS.totalBytes
      )
        throw new Error('WORKSPACE_SCAN_LIMIT');
      const bytes = readFileSync(full),
        artifactHash = createHash('sha256').update(bytes).digest('hex'),
        virtualPath = prefix ? `${prefix}${path}` : path;
      scan.entries.push({ path: virtualPath, artifactHash, size: bytes.length });
      scan.contents.set(virtualPath, bytes);
      scan.totalBytes += bytes.length;
    }
  };
  walk(root, '');
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Add an additional project directory to a direct workspace.
 *
 * Files are addressed as `<alias>/<relative path>`, so one revision still covers
 * every writable root and undo/diff do not need a second storage model.
 */
export function addWorkspaceRoot(
  dataDir: string,
  revisionHash: string,
  rootPath: string,
): { revisionHash: string; revision: WorkspaceRevision } {
  const revision = loadWorkspaceRevision(dataDir, revisionHash);
  if (!revision.sourceRoot) throw new Error('WORKSPACE_NOT_DIRECT');
  if (revision.sequence >= WORKSPACE_LIMITS.revisions) throw new Error('WORKSPACE_REVISION_LIMIT');
  if (!isAbsolute(rootPath)) throw new Error('WORKSPACE_INVALID_ROOT');
  let canonicalRoot: string;
  try {
    canonicalRoot = canonical(rootPath);
    if (!statSync(canonicalRoot).isDirectory()) throw new Error('WORKSPACE_INVALID_ROOT');
  } catch {
    throw new Error('WORKSPACE_INVALID_ROOT');
  }
  const primary = canonical(revision.sourceRoot),
    roots = revision.roots ?? [];
  if (inside(primary, canonicalRoot) || inside(canonicalRoot, primary))
    throw new Error('WORKSPACE_ROOT_OVERLAP');
  if (roots.some((root) => canonical(root.path) === canonicalRoot))
    throw new Error('WORKSPACE_ROOT_EXISTS');
  if (roots.length >= 8) throw new Error('WORKSPACE_ROOT_LIMIT');
  const currentManifest = loadProjectManifest(dataDir, revision.project);
  let nextAlias = 1;
  while (
    roots.some((root) => root.alias === `root-${nextAlias}`) ||
    currentManifest.entries.some((entry) => entry.path.startsWith(`root-${nextAlias}/`))
  )
    nextAlias++;
  const alias = `root-${nextAlias}`,
    scan: RootScan = { entries: [], contents: new Map(), totalBytes: 0 };
  collectRoot(canonicalRoot, `${alias}/`, scan);
  if (!scan.entries.length) throw new Error('WORKSPACE_ROOT_EMPTY');
  const entries = [...currentManifest.entries, ...scan.entries].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    ),
    totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (new Set(entries.map((entry) => entry.path.toLowerCase())).size !== entries.length)
    throw new Error('WORKSPACE_PATH_COLLISION');
  const manifest = ProjectManifestSchema.parse({ ...currentManifest, entries, totalBytes });
  namespace(manifest);
  const changes = diff(currentManifest, manifest);
  if (!changes.length) throw new Error('WORKSPACE_ROOT_EMPTY');
  const next = WorkspaceRevisionSchema.parse({
    ...revision,
    parentRevisionHash: revisionHash,
    sequence: revision.sequence + 1,
    project: {
      ...revision.project,
      manifestHash: createHash('sha256').update(canonicalJson(manifest)).digest('hex'),
      fileCount: entries.length,
      totalBytes,
    },
    roots: [...roots, { alias, path: canonicalRoot }],
    changes,
  });
  const artifacts = new ArtifactStore(dataDir);
  try {
    for (const entry of scan.entries) {
      const bytes = scan.contents.get(entry.path);
      if (bytes) artifacts.put(bytes);
    }
    artifacts.put(canonicalJson(manifest));
    return { revisionHash: artifacts.put(canonicalJson(next)).hash, revision: next };
  } finally {
    artifacts.close();
  }
}

/**
 * Fold external edits in the project directory into a new revision.
 *
 * Called before a model turn, so `workspace.*` reads and edits see the same
 * content a person would see on disk. The revision chain stays authoritative for
 * diffs and undo; this step only records what is already on disk.
 */
export function syncWorkspaceFromDisk(
  dataDir: string,
  revisionHash: string,
): { revisionHash: string; revision: WorkspaceRevision } | null {
  const revision = loadWorkspaceRevision(dataDir, revisionHash);
  if (!revision.sourceRoot) return null;
  let rootInfo;
  try {
    rootInfo = statSync(revision.sourceRoot);
  } catch {
    return null;
  }
  if (!rootInfo.isDirectory()) return null;
  if (revision.sequence >= WORKSPACE_LIMITS.revisions) return null;
  const currentManifest = loadProjectManifest(dataDir, revision.project),
    artifacts = new ArtifactStore(dataDir),
    scan: RootScan = { entries: [], contents: new Map(), totalBytes: 0 };
  try {
    try {
      collectRoot(revision.sourceRoot, '', scan);
      for (const root of revision.roots ?? []) collectRoot(root.path, `${root.alias}/`, scan);
    } catch {
      return null;
    }
    const { entries, contents, totalBytes } = scan;
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const manifest = ProjectManifestSchema.parse({ ...currentManifest, entries, totalBytes }),
      manifestContent = canonicalJson(manifest),
      manifestHash = createHash('sha256').update(manifestContent).digest('hex');
    if (manifestHash === revision.project.manifestHash) return null;
    const changes = diff(currentManifest, manifest);
    if (!changes.length) return null;
    const next = WorkspaceRevisionSchema.parse({
      ...revision,
      parentRevisionHash: revisionHash,
      sequence: revision.sequence + 1,
      project: { ...revision.project, manifestHash, fileCount: entries.length, totalBytes },
      changes,
    });
    for (const change of changes) {
      if (change.afterHash === null) continue;
      const bytes = contents.get(change.path);
      if (bytes) artifacts.put(bytes);
    }
    artifacts.put(manifestContent);
    const nextContent = canonicalJson(next);
    return { revisionHash: artifacts.put(nextContent).hash, revision: next };
  } finally {
    artifacts.close();
  }
}

/**
 * Copy one committed revision's changed files onto the real project directory.
 *
 * Called by the actor only after the edit receipt validated and before the head
 * moves, so a conflict aborts the settlement instead of leaving a head that the
 * disk never saw. The artifact revision remains the authority for diffs and undo.
 */
export function materializeWorkspaceRevision(
  dataDir: string,
  fromHash: string,
  toHash: string,
): void {
  const from = loadWorkspaceRevision(dataDir, fromHash),
    to = loadWorkspaceRevision(dataDir, toHash);
  if (!to.sourceRoot) return;
  if (from.workspaceId !== to.workspaceId || to.parentRevisionHash !== fromHash)
    throw new Error('WORKSPACE_MATERIALIZE_MISMATCH');
  const fromManifest = loadProjectManifest(dataDir, from.project),
    toManifest = loadProjectManifest(dataDir, to.project),
    changes = diff(fromManifest, toManifest);
  if (!changes.length) return;
  const artifacts = new ArtifactStore(dataDir, { readOnly: true }),
    pending = new Map<string, Buffer>(),
    edits = changes.map((change) => {
      const entry = toManifest.entries.find((item) => item.path === change.path);
      if (!entry)
        return { path: change.path, op: 'delete' as const, expectedHash: change.beforeHash };
      pending.set(change.path, artifacts.read(entry.artifactHash));
      return {
        path: change.path,
        op: change.beforeHash === null ? ('create' as const) : ('replace' as const),
        expectedHash: change.beforeHash,
      };
    });
  commitWorkspaceDisk(planWorkspaceDisk(to.sourceRoot, to.roots, edits, pending));
}

export function getWorkspaceChanges(
  dataDir: string,
  baseInput: ProjectSnapshotSummary,
  revisionHash: string,
  afterPath?: string,
  limit = 50,
): WorkspaceChangesPage {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('INVALID_DIFF_LIMIT');
  const base = ProjectSnapshotSummarySchema.parse(baseInput),
    revision = loadWorkspaceRevision(dataDir, revisionHash);
  if (base.id !== revision.baseSnapshotId || base.manifestHash !== revision.baseManifestHash)
    throw new Error('WORKSPACE_BASE_MISMATCH');
  const baseManifest = loadProjectManifest(dataDir, base),
    headManifest = loadProjectManifest(dataDir, revision.project);
  const all = diff(baseManifest, headManifest);
  if (afterPath !== undefined && !all.some((change) => change.path === afterPath))
    throw new Error('INVALID_DIFF_CURSOR');
  const remaining = all.filter((change) => afterPath === undefined || change.path > afterPath),
    changes = remaining.slice(0, limit);
  const hasMore = remaining.length > limit;
  return {
    workspaceId: revision.workspaceId,
    revisionHash,
    baseSnapshotId: base.id,
    baseManifestHash: base.manifestHash,
    changes,
    totalChanges: all.length,
    nextAfterPath: hasMore ? changes.at(-1)!.path : null,
    hasMore,
  };
}

/**
 * Restore `targetHash`'s content as a new revision on top of `headHash`.
 *
 * History is never rewritten: the result is an ordinary child revision whose
 * manifest equals the target's, so every earlier revision stays readable, an undo
 * can itself be undone, and the caller needs no write authority beyond the
 * working copy it already had. This is the `git revert` shape, not a reset.
 */
export function revertWorkspaceRevision(
  dataDir: string,
  headHash: string,
  targetHash: string,
): { revisionHash: string; revision: WorkspaceRevision } {
  const head = loadWorkspaceRevision(dataDir, headHash),
    target = loadWorkspaceRevision(dataDir, targetHash),
    history = new ArtifactStore(dataDir, { readOnly: true });
  if (head.workspaceId !== target.workspaceId) throw new Error('WORKSPACE_REVERT_MISMATCH');
  assertWorkspaceAncestor(head, target, targetHash, (hash) => rawRevision(history, hash));
  if (head.sequence + 1 > WORKSPACE_LIMITS.revisions) throw new Error('WORKSPACE_REVISION_LIMIT');
  const currentManifest = loadProjectManifest(dataDir, head.project),
    restoredManifest = loadProjectManifest(dataDir, target.project),
    changes = diff(currentManifest, restoredManifest);
  if (changes.length === 0) throw new Error('WORKSPACE_REVERT_NO_CHANGE');
  const next = WorkspaceRevisionSchema.parse({
    ...head,
    parentRevisionHash: headHash,
    sequence: head.sequence + 1,
    project: target.project,
    changes,
  });
  // Re-running the same revert must produce the same hash, so it is safe to retry.
  const artifacts = new ArtifactStore(dataDir);
  try {
    const revisionHash = artifacts.put(canonicalJson(next)).hash;
    return { revisionHash, revision: next };
  } finally {
    artifacts.close();
  }
}

/** Trusted user review of a bound revision. Each side is paged independently by exact UTF-8 offsets. */
export function readWorkspaceFile(
  dataDir: string,
  revisionHash: string,
  rawInput: unknown,
): WorkspaceFilePage {
  const input = WorkspaceFileInputSchema.parse(rawInput),
    revision = loadWorkspaceRevision(dataDir, revisionHash);
  let summary = revision.project;
  if (input.side === 'BASE') {
    const manifest = ProjectManifestSchema.parse(
      JSON.parse(
        new ArtifactStore(dataDir, { readOnly: true })
          .read(revision.baseManifestHash)
          .toString('utf8'),
      ),
    );
    namespace(manifest);
    summary = ProjectSnapshotSummarySchema.parse({
      ...revision.project,
      id: revision.baseSnapshotId,
      manifestHash: revision.baseManifestHash,
      createdAt: manifest.createdAt,
      fileCount: manifest.entries.length,
      totalBytes: manifest.totalBytes,
      excludedCount: manifest.excludedCount,
      partial: manifest.partial,
    });
  }
  const manifest = loadProjectManifest(dataDir, summary),
    entry = manifest.entries.find((entry) => entry.path === input.path);
  const base = {
    workspaceId: revision.workspaceId,
    revisionHash,
    path: input.path,
    side: input.side,
  };
  if (!entry) {
    if (input.offsetBytes !== 0) throw new Error('INVALID_UTF8_OFFSET');
    return WorkspaceFilePageSchema.parse({
      ...base,
      artifactHash: null,
      fileBytes: 0,
      offsetBytes: 0,
      bytesRead: 0,
      text: '',
      nextOffsetBytes: null,
      truncated: false,
      missing: true,
    });
  }
  const result = executeProjectTool(dataDir, summary, {
    name: 'project.read',
    arguments: { path: input.path, offsetBytes: input.offsetBytes, maxBytes: input.maxBytes },
  });
  if (result.payload.kind !== 'read' || result.status !== 'OK')
    throw new Error(
      result.payload.kind === 'error' ? result.payload.code : 'WORKSPACE_FILE_READ_ERROR',
    );
  const page: WorkspaceFilePage = {
    ...base,
    artifactHash: entry.artifactHash,
    fileBytes: entry.size,
    offsetBytes: result.payload.offsetBytes,
    bytesRead: result.payload.bytesRead,
    text: result.payload.text,
    nextOffsetBytes: result.nextOffsetBytes,
    truncated: result.truncated,
    missing: false,
  };
  while (Buffer.byteLength(JSON.stringify(page)) > PROJECT_LIMITS.resultBytes) {
    page.text = halfText(page.text);
    page.bytesRead = Buffer.byteLength(page.text);
    if (!page.bytesRead) throw new Error('WORKSPACE_FILE_RESULT_LIMIT');
    page.truncated = true;
    page.nextOffsetBytes = page.offsetBytes + page.bytesRead;
  }
  return WorkspaceFilePageSchema.parse(page);
}

export { countLineChanges, LINE_COUNT_LIMITS, type LineCounts } from './line-counts.js';
