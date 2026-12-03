import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  ProjectManifestSchema,
  PROJECT_POLICY_VERSION,
  PROJECT_LIMITS,
  ProjectPathSchema,
  type ProjectEntry,
  type ProjectSnapshotSummary,
} from '../../contracts/src/project.js';
import { REMOTE_FILE_BYTES, type RemoteFile } from '../../contracts/src/execution-location.js';
import { projectPathExclusion } from '../../projects/src/index.js';
import { ArtifactStore } from '../../storage/src/index.js';
import {
  sha256,
  remoteError,
  type RemoteConnection,
} from '../../execution/src/remote-transport.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const entry = z.strictObject({
  path: ProjectPathSchema,
  hash,
  size: z.number().int().min(0).max(REMOTE_FILE_BYTES),
});
const file = entry.extend({ data: z.string().max(Math.ceil(REMOTE_FILE_BYTES / 3) * 4) });
const tree = z.strictObject({
  files: z
    .array(
      z.strictObject({
        path: z.string().max(1024),
        size: z.number().int().min(0).max(REMOTE_FILE_BYTES),
      }),
    )
    .max(PROJECT_LIMITS.scannedEntries),
  excluded: z.number().int().min(0).max(PROJECT_LIMITS.scannedEntries),
});
const list = z.strictObject({
  path: ProjectPathSchema.nullable(),
  entries: z
    .array(
      z.strictObject({
        name: z.string().max(255),
        kind: z.enum(['directory', 'file']),
        size: z.number().int().nonnegative().nullable(),
      }),
    )
    .max(512),
});
const ignoredTrees = [
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.cache',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  '.gcloud',
  '.codex',
  '.claude',
  '.agents',
  'secrets',
  'credentials',
];
const allowed = (path: string) =>
  ProjectPathSchema.safeParse(path).success &&
  !projectPathExclusion(path) &&
  !path.split('/').some((part) => part.toLowerCase().startsWith('.horae-transfer-'));

function bytesOf(data: string): Buffer {
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > REMOTE_FILE_BYTES || bytes.toString('base64') !== data)
    throw remoteError('REMOTE_FILE_ENCODING');
  return bytes;
}
function verified(remote: RemoteFile, path: string): Buffer {
  if (!allowed(path)) throw remoteError('REMOTE_PATH_DENIED');
  const bytes = bytesOf(remote.data);
  if (remote.path !== path || remote.size !== bytes.length || remote.hash !== sha256(bytes))
    throw remoteError('REMOTE_FILE_MISMATCH');
  return bytes;
}

export class RemoteWorkspace {
  constructor(private readonly connection: RemoteConnection) {}

  private async json<T>(
    schema: z.ZodType<T>,
    command: Parameters<RemoteConnection['call']>[0],
  ): Promise<T> {
    return schema.parse(
      JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(await this.connection.call(command)),
      ),
    );
  }

  async list(path: string | undefined) {
    if (path && !allowed(path)) throw remoteError('REMOTE_PATH_DENIED');
    const view = await this.json(list, { action: 'list', path: path ?? null });
    if (view.path !== (path ?? null)) throw remoteError('REMOTE_PATH_MISMATCH');
    return {
      ...view,
      entries: view.entries.filter(
        ({ name }) => !name.includes('/') && allowed(path ? path + '/' + name : name),
      ),
    };
  }

  async read(path: string) {
    if (!allowed(path)) throw remoteError('REMOTE_PATH_DENIED');
    const result = await this.json(file, { action: 'read', path });
    verified(result, path);
    return result;
  }

  async write(path: string, expectedHash: string | null, data: string) {
    if (!allowed(path)) throw remoteError('REMOTE_PATH_DENIED');
    const bytes = bytesOf(data);
    const result = await this.json(entry, { action: 'write', path, expectedHash, data });
    if (result.path !== path || result.hash !== sha256(bytes) || result.size !== bytes.length)
      throw remoteError('REMOTE_FILE_MISMATCH');
    return result;
  }

  async snapshot(dataDir: string, label: string) {
    const scanned = await this.json(tree, {
      action: 'tree',
      skip: ignoredTrees,
      limit: PROJECT_LIMITS.scannedEntries,
    });
    const entries: ProjectEntry[] = [];
    let excludedCount = scanned.excluded;
    let totalBytes = 0;
    const booked = new Set<string>();
    const selected = scanned.files
      .sort((a, b) => (a.path < b.path ? -1 : Number(a.path > b.path)))
      .filter(({ path }) => {
        const folded = path.toLowerCase();
        if (!allowed(path) || booked.has(folded) || booked.size >= PROJECT_LIMITS.files) {
          excludedCount++;
          return false;
        }
        booked.add(folded);
        return true;
      });
    const artifacts = new ArtifactStore(dataDir);
    try {
      for (let index = 0; index < selected.length; index += 32) {
        const paths = selected.slice(index, index + 32).map(({ path }) => path);
        const batch = await this.json(z.array(file).max(32), { action: 'read_many', paths });
        if (batch.length !== paths.length) throw remoteError('REMOTE_FILE_MISMATCH');
        for (const [offset, item] of batch.entries()) {
          const bytes = verified(item, paths[offset]!);
          const text = new TextDecoder('utf-8', { fatal: true });
          let decodable = false;
          try {
            decodable = !text.decode(bytes).includes('\0');
          } catch {}
          if (!decodable || totalBytes + bytes.length > PROJECT_LIMITS.totalBytes) {
            excludedCount++;
            continue;
          }
          totalBytes += bytes.length;
          entries.push({
            path: item.path,
            artifactHash: artifacts.put(bytes).hash,
            size: bytes.length,
          });
        }
      }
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
        exclusions: excludedCount
          ? [{ reason: 'REMOTE_CAPTURE_EXCLUDED', count: excludedCount }]
          : [],
      });
      const summary: ProjectSnapshotSummary = {
        id: randomUUID(),
        label,
        manifestHash: artifacts.put(canonicalJson(manifest)).hash,
        createdAt,
        fileCount: entries.length,
        totalBytes,
        excludedCount,
        partial: manifest.partial,
        policyVersion: PROJECT_POLICY_VERSION,
      };
      return { summary, remoteTreeHash: sha256(canonicalJson({ entries, excludedCount })) };
    } finally {
      artifacts.close();
    }
  }
}
