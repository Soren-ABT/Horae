import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  PROJECT_LIMITS,
  PROJECT_POLICY_VERSION,
  ProjectManifestSchema,
  ProjectPathSchema,
  ProjectSnapshotSummarySchema,
  ProjectToolCallSchema,
  ProjectToolResultSchema,
  type ProjectManifest,
  type ProjectSnapshotSummary,
  type ProjectToolResult,
} from '../../contracts/src/project.js';
import { NativeProjectSession, type HostOptions } from '../../host/src/index.js';
import { ArtifactStore } from '../../storage/src/index.js';

const excludedNames = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.venv',
  'venv',
  '.horae',
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  '.gcloud',
  '.codex',
  '.claude',
  '.agents',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'credentials',
  'secrets',
  '__pycache__',
  '.next',
  '.cache',
  '.tools',
  'test-results',
  'dist',
  'build',
  'target',
]);
export function projectPathExclusion(path: string): string | null {
  for (const segment of path.split('/')) {
    const name = segment.toLowerCase();
    if (
      excludedNames.has(name) ||
      /^\.env(?:\.|$)/.test(name) ||
      /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.|$)/.test(name) ||
      /\.(?:pem|key|p12|pfx|keystore|jks)$/i.test(name)
    )
      return 'DEFAULT_EXCLUSION';
  }
  return null;
}
function decode(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes('\0')) throw new Error('BINARY_OR_INVALID_UTF8');
  return text;
}
function canonicalLocalPath(path: string): string {
  const canonical = win32.normalize(realpathSync.native(path));
  // Node may return the extended local-drive spelling for a long path.
  return /^\\\\\?\\[A-Za-z]:\\/.test(canonical) ? canonical.slice(4) : canonical;
}
function within(path: string, directory: string): boolean {
  const child = path.toLowerCase(),
    parent = directory.toLowerCase().replace(/\\+$/, '');
  return child === parent || child.startsWith(parent + '\\');
}
function validateProjectRoot(rootPath: string): string {
  if (
    !/^[A-Za-z]:\\[^\\]/.test(rootPath) ||
    rootPath.length >= 4096 ||
    rootPath.includes('/') ||
    rootPath.endsWith('\\')
  )
    throw new Error('INVALID_PROJECT_ROOT');
  const components = rootPath.slice(3).split('\\');
  for (const component of components) ProjectPathSchema.parse(component);
  if (components.some((component) => projectPathExclusion(component)))
    throw new Error('EXCLUDED_PROJECT_ROOT');
  return win32.normalize(rootPath);
}

/** Explicit local import only. No shells, Git hooks, project configuration or executable parsers. */
export async function importProjectSnapshot(
  dataDir: string,
  rootPath: string,
  options: HostOptions & { label?: string; signal?: AbortSignal } = {},
): Promise<{ summary: ProjectSnapshotSummary; sourceRoot: string }> {
  const sourceRoot = validateProjectRoot(rootPath),
    artifacts = new ArtifactStore(dataDir);
  try {
    // This guard protects our current runtime even when the user gives it an ordinary
    // directory name. Native handles still enforce source traversal containment;
    // pathname canonicalization is not claimed to defeat hostile same-user SUBST aliases.
    const canonicalRoot = canonicalLocalPath(sourceRoot);
    const runtimeRoot = canonicalLocalPath(win32.dirname(artifacts.directory));
    if (within(canonicalRoot, runtimeRoot)) throw new Error('RUNTIME_PROJECT_ROOT');
    const runtimeRelative = within(runtimeRoot, canonicalRoot)
      ? win32.relative(canonicalRoot, runtimeRoot).split('\\').join('/').toLowerCase()
      : undefined;
    const session = await NativeProjectSession.open(sourceRoot, options);
    const abort = () => session.close();
    options.signal?.addEventListener('abort', abort, { once: true });
    const entries: ProjectManifest['entries'] = [],
      exclusions = new Map<string, number>(),
      seen = new Set<string>();
    let totalBytes = 0,
      excludedCount = 0,
      scanned = 0;
    const exclude = (reason: string, count = 1) => {
      excludedCount += count;
      exclusions.set(reason, (exclusions.get(reason) ?? 0) + count);
    };
    try {
      const directories = [''];
      while (directories.length) {
        if (options.signal?.aborted) throw new Error('PROJECT_IMPORT_ABORTED');
        const directory = directories.pop()!;
        let children;
        try {
          children = await session.list(directory);
        } catch (error) {
          if (
            directory === '' ||
            !(error instanceof Error) ||
            !error.message.startsWith('PROJECT_NATIVE_ERROR:')
          )
            throw error;
          exclude('UNREADABLE_DIRECTORY');
          continue;
        }
        children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const child of children) {
          if (++scanned > PROJECT_LIMITS.scannedEntries) throw new Error('PROJECT_SCAN_LIMIT');
          const path = directory ? `${directory}/${child.name}` : child.name;
          if (!ProjectPathSchema.safeParse(path).success) {
            exclude('UNSUPPORTED_PATH');
            continue;
          }
          const key = path.toLowerCase();
          if (seen.has(key)) throw new Error('PROJECT_PATH_COLLISION');
          seen.add(key);
          if (
            runtimeRelative &&
            (key === runtimeRelative || key.startsWith(runtimeRelative + '/'))
          ) {
            exclude('RUNTIME_DATA_DIRECTORY');
            continue;
          }
          if (projectPathExclusion(path)) {
            exclude('DEFAULT_EXCLUSION');
            continue;
          }
          if (child.attributes & 0x400) {
            exclude('REPARSE_POINT');
            continue;
          }
          if (child.attributes & 0x10) {
            directories.push(path);
            continue;
          }
          if (entries.length >= PROJECT_LIMITS.files) {
            exclude('FILE_COUNT_LIMIT');
            continue;
          }
          // Enumeration sizes only conservatively skip candidates. The same-handle read still
          // verifies actual bounds, and publication checks actual returned bytes again.
          if (child.size > PROJECT_LIMITS.fileBytes) {
            exclude('FILE_SIZE_LIMIT');
            continue;
          }
          if (
            totalBytes + child.size > PROJECT_LIMITS.totalBytes ||
            totalBytes === PROJECT_LIMITS.totalBytes
          ) {
            exclude('TOTAL_SIZE_LIMIT');
            continue;
          }
          let bytes: Uint8Array;
          try {
            bytes = (await session.read(path)).bytes;
          } catch (error) {
            if (options.signal?.aborted) throw new Error('PROJECT_IMPORT_ABORTED');
            if (!(error instanceof Error) || !error.message.startsWith('PROJECT_NATIVE_ERROR:'))
              throw error;
            exclude('UNSAFE_OR_UNREADABLE_FILE');
            continue;
          }
          if (bytes.byteLength > PROJECT_LIMITS.fileBytes) {
            exclude('FILE_SIZE_LIMIT');
            continue;
          }
          if (totalBytes + bytes.byteLength > PROJECT_LIMITS.totalBytes) {
            exclude('TOTAL_SIZE_LIMIT');
            continue;
          }
          try {
            decode(bytes);
          } catch {
            exclude('BINARY_OR_INVALID_UTF8');
            continue;
          }
          const artifact = artifacts.put(bytes);
          entries.push({ path, artifactHash: artifact.hash, size: artifact.size });
          totalBytes += artifact.size;
        }
      }
      if (options.signal?.aborted) throw new Error('PROJECT_IMPORT_ABORTED');
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const createdAt = new Date().toISOString();
      const manifest = ProjectManifestSchema.parse({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: PROJECT_POLICY_VERSION,
        createdAt,
        consistency: 'per-file-capture',
        entries,
        totalBytes,
        excludedCount,
        partial: excludedCount > 0,
        exclusions: [...exclusions]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([reason, count]) => ({ reason, count })),
      });
      const stored = artifacts.put(canonicalJson(manifest));
      const summary = ProjectSnapshotSummarySchema.parse({
        id: randomUUID(),
        label: options.label ?? win32.basename(sourceRoot),
        manifestHash: stored.hash,
        createdAt,
        fileCount: entries.length,
        totalBytes,
        excludedCount,
        partial: manifest.partial,
        policyVersion: PROJECT_POLICY_VERSION,
      });
      return { summary, sourceRoot };
    } finally {
      options.signal?.removeEventListener('abort', abort);
      await session.closeAndWait();
    }
  } finally {
    artifacts.close();
  }
}

export function loadProjectManifest(
  dataDir: string,
  input: ProjectSnapshotSummary,
): ProjectManifest {
  const summary = ProjectSnapshotSummarySchema.parse(input);
  const manifest = ProjectManifestSchema.parse(
    JSON.parse(
      new ArtifactStore(dataDir, { readOnly: true }).read(summary.manifestHash).toString('utf8'),
    ),
  );
  if (
    manifest.createdAt !== summary.createdAt ||
    manifest.entries.length !== summary.fileCount ||
    manifest.totalBytes !== summary.totalBytes ||
    manifest.excludedCount !== summary.excludedCount ||
    manifest.partial !== summary.partial ||
    manifest.policyVersion !== summary.policyVersion
  )
    throw new Error('PROJECT_MANIFEST_MISMATCH');
  return manifest;
}
function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}
function fits(result: ProjectToolResult): boolean {
  return bytes(result) <= PROJECT_LIMITS.resultBytes - 128;
}
function prefix(path: string, wanted: string | undefined): boolean {
  return wanted === undefined || path === wanted || path.startsWith(wanted + '/');
}
function base(summary: ProjectSnapshotSummary): ProjectToolResult {
  return {
    snapshotId: summary.id,
    manifestHash: summary.manifestHash,
    status: 'OK',
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
    sourceRefs: [],
    scannedBytes: 0,
    payload: { kind: 'list', entries: [] },
  };
}
function error(
  summary: ProjectSnapshotSummary,
  status: ProjectToolResult['status'],
  code: string,
): ProjectToolResult {
  return { ...base(summary), status, payload: { kind: 'error', code, message: code } };
}

/** Reads only verified snapshot artifacts. The selected live root is never reopened. */
export function executeProjectTool(
  dataDir: string,
  input: ProjectSnapshotSummary,
  rawCall: unknown,
): ProjectToolResult {
  const summary = ProjectSnapshotSummarySchema.parse(input),
    parsed = ProjectToolCallSchema.safeParse(rawCall);
  if (!parsed.success) return error(summary, 'INVALID_REQUEST', 'INVALID_PROJECT_CALL');
  const call = parsed.data,
    manifest = loadProjectManifest(dataDir, summary),
    artifacts = new ArtifactStore(dataDir, { readOnly: true }),
    result = base(summary);
  if (call.name === 'project.list') {
    const all = manifest.entries.filter((entry) => prefix(entry.path, call.arguments.pathPrefix)),
      cursor = call.arguments.cursor;
    if (cursor > all.length) return error(summary, 'INVALID_REQUEST', 'INVALID_CURSOR');
    result.payload = { kind: 'list', entries: [] };
    for (let i = cursor; i < all.length; i++) {
      const entry = all[i]!;
      result.payload.entries.push(entry);
      result.sourceRefs.push({ path: entry.path, artifactHash: entry.artifactHash });
      if (!fits(result)) {
        result.payload.entries.pop();
        result.sourceRefs.pop();
        result.truncated = true;
        result.nextCursor = i;
        break;
      }
      if (result.payload.entries.length >= call.arguments.limit) {
        result.truncated = i + 1 < all.length;
        result.nextCursor = result.truncated ? i + 1 : null;
        break;
      }
    }
  } else if (call.name === 'project.read') {
    const entry = manifest.entries.find((entry) => entry.path === call.arguments.path);
    if (!entry) return error(summary, 'NOT_FOUND', 'PROJECT_FILE_NOT_FOUND');
    const content = artifacts.read(entry.artifactHash);
    if (content.length !== entry.size) throw new Error('PROJECT_ENTRY_SIZE_MISMATCH');
    decode(content);
    result.scannedBytes = content.length;
    const offset = call.arguments.offsetBytes;
    if (offset > content.length || (offset < content.length && (content[offset]! & 0xc0) === 0x80))
      return {
        ...error(summary, 'INVALID_REQUEST', 'INVALID_UTF8_OFFSET'),
        scannedBytes: content.length,
      };
    let end = Math.min(content.length, offset + call.arguments.maxBytes);
    while (end > offset && end < content.length && (content[end]! & 0xc0) === 0x80) end--;
    if (end === offset && offset < content.length)
      return {
        ...error(summary, 'INVALID_REQUEST', 'READ_LIMIT_SPLITS_CODEPOINT'),
        scannedBytes: content.length,
      };
    result.payload = {
      kind: 'read',
      path: entry.path,
      text: decode(content.subarray(offset, end)),
      offsetBytes: offset,
      bytesRead: end - offset,
    };
    result.sourceRefs = [
      {
        path: entry.path,
        artifactHash: entry.artifactHash,
        offsetBytes: offset,
        lengthBytes: end - offset,
      },
    ];
    result.truncated = end < content.length;
    result.nextOffsetBytes = result.truncated ? end : null;
    while (!fits(result) && end > offset) {
      end = offset + Math.floor((end - offset) / 2);
      while (end > offset && (content[end]! & 0xc0) === 0x80) end--;
      result.payload.text = decode(content.subarray(offset, end));
      result.payload.bytesRead = end - offset;
      result.sourceRefs[0]!.lengthBytes = end - offset;
      result.truncated = true;
      result.nextOffsetBytes = end;
    }
    if (end === offset && offset < content.length)
      return {
        ...error(summary, 'LIMIT_EXCEEDED', 'RESULT_BYTE_LIMIT'),
        scannedBytes: content.length,
      };
  } else {
    result.payload = { kind: 'search', matches: [] };
    const args = call.arguments;
    const entries = manifest.entries.filter((entry) => prefix(entry.path, args.pathPrefix));
    // Cursor is a matching-line ordinal. Literal search may rescan a bounded snapshot; each scan is metered.
    let matchesSeen = 0,
      full = false;
    for (const entry of entries) {
      const content = artifacts.read(entry.artifactHash);
      if (content.length !== entry.size) throw new Error('PROJECT_ENTRY_SIZE_MISMATCH');
      const text = decode(content);
      result.scannedBytes += content.length;
      const lines = text.split('\n');
      for (let line = 0; line < lines.length; line++) {
        const value = lines[line]!;
        const at = value.indexOf(args.query);
        if (at < 0) continue;
        if (matchesSeen++ < args.cursor) continue;
        if (full) {
          result.truncated = true;
          result.nextCursor = matchesSeen - 1;
          break;
        }
        const excerpt = value
          .slice(Math.max(0, at - 80), at + Math.min(args.query.length, 256) + 160)
          .slice(0, 1024);
        result.payload.matches.push({
          path: entry.path,
          artifactHash: entry.artifactHash,
          line: line + 1,
          excerpt,
        });
        result.sourceRefs.push({ path: entry.path, artifactHash: entry.artifactHash });
        if (!fits(result)) {
          result.payload.matches.pop();
          result.sourceRefs.pop();
          result.truncated = true;
          result.nextCursor = matchesSeen - 1;
          break;
        }
        full = result.payload.matches.length >= args.limit;
      }
      if (result.truncated) break;
    }
    if (args.cursor > matchesSeen)
      return {
        ...error(summary, 'INVALID_REQUEST', 'INVALID_CURSOR'),
        scannedBytes: result.scannedBytes,
      };
  }
  // Pagination metadata can add a few bytes after a candidate row; reserve below the hard limit.
  return ProjectToolResultSchema.parse(result);
}
