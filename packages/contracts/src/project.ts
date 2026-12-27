import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';

export const PROJECT_LIMITS = Object.freeze({
  files: 5000,
  fileBytes: 1024 * 1024,
  totalBytes: 32 * 1024 * 1024,
  pathBytes: 1024,
  depth: 32,
  scannedEntries: 20000,
  resultBytes: 32 * 1024,
  readBytes: 16384,
  listEntries: 100,
  searchMatches: 50,
});
export const PROJECT_POLICY_VERSION = 'project-readonly-v1' as const;

type ProjectReadRange = { offsetBytes: number; maxBytes: number };

/** A page may inspect one extra byte to avoid splitting a UTF-8 character.
 * The inspected range is independent of the text that fits in the receipt. */
export function projectReadWindowBytes(size: number, { offsetBytes, maxBytes }: ProjectReadRange) {
  return Math.max(0, Math.min(size - offsetBytes, maxBytes + 1));
}

/** Offset zero verifies the entire immutable artifact. At later offsets a
 * cache miss (or a legacy read) can still require that same full scan. */
export function matchesProjectReadScan(size: number, range: ProjectReadRange, scanned: number) {
  return (
    range.offsetBytes >= 0 &&
    range.offsetBytes <= size &&
    (scanned === size || (range.offsetBytes > 0 && scanned === projectReadWindowBytes(size, range)))
  );
}

/** A truncated result must advance to the first unread byte; a final
 * result must reach the end without advertising another page. */
export function matchesReadCursor(
  size: number,
  { offsetBytes, bytesRead }: { offsetBytes: number; bytesRead: number },
  { truncated, nextOffsetBytes }: { truncated: boolean; nextOffsetBytes: number | null },
) {
  const end = offsetBytes + bytesRead;
  return (
    end <= size &&
    truncated === end < size &&
    (truncated ? bytesRead > 0 && nextOffsetBytes === end : nextOffsetBytes === null)
  );
}

const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);
const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const ProjectPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .superRefine((path, context) => {
    const parts = path.split('/');
    if (
      new TextEncoder().encode(path).length > PROJECT_LIMITS.pathBytes ||
      parts.length > PROJECT_LIMITS.depth ||
      /[\\:\x00-\x1f\x7f<>"|?*]/.test(path) ||
      parts.some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          /[. ]$/.test(part) ||
          part.length > 255 ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
    )
      context.addIssue({ code: 'custom', message: 'Invalid canonical relative project path' });
    if (/\p{Surrogate}/u.test(path))
      context.addIssue({ code: 'custom', message: 'Invalid Unicode path' });
  });
export const ProjectEntrySchema = z.strictObject({
  path: ProjectPathSchema,
  artifactHash: Hash,
  size: Count.max(PROJECT_LIMITS.fileBytes),
});
export type ProjectEntry = z.infer<typeof ProjectEntrySchema>;
export const ProjectSnapshotSummarySchema = z.strictObject({
  id: Id,
  label: z.string().min(1).max(256),
  manifestHash: Hash,
  createdAt: z.iso.datetime(),
  fileCount: Count.max(PROJECT_LIMITS.files),
  totalBytes: Count.max(PROJECT_LIMITS.totalBytes),
  excludedCount: Count,
  partial: z.boolean(),
  policyVersion: z.literal(PROJECT_POLICY_VERSION),
  /** Additional directories folded into this view as `<alias>/<path>`. */
  roots: z
    .array(
      z.strictObject({
        alias: z.string().regex(/^root-[1-9][0-9]*$/),
        path: z.string().min(1).max(4096),
      }),
    )
    .max(8)
    .optional(),
});
export type ProjectSnapshotSummary = z.infer<typeof ProjectSnapshotSummarySchema>;
export const ProjectManifestSchema = z
  .strictObject({
    version: z.literal(1),
    kind: z.literal('project-snapshot'),
    policyVersion: z.literal(PROJECT_POLICY_VERSION),
    createdAt: z.iso.datetime(),
    consistency: z.literal('per-file-capture'),
    entries: z.array(ProjectEntrySchema).max(PROJECT_LIMITS.files),
    totalBytes: Count.max(PROJECT_LIMITS.totalBytes),
    excludedCount: Count,
    partial: z.boolean(),
    exclusions: z
      .array(
        z.strictObject({
          path: ProjectPathSchema.optional(),
          reason: z.string().min(1).max(80),
          count: Count,
        }),
      )
      .max(64),
  })
  .superRefine((manifest, context) => {
    if (manifest.entries.reduce((sum, entry) => sum + entry.size, 0) !== manifest.totalBytes)
      context.addIssue({ code: 'custom', message: 'Manifest size total mismatch' });
    const paths = manifest.entries.map((entry) => entry.path);
    if (
      new Set(paths.map((path) => path.toLowerCase())).size !== paths.length ||
      paths.some((path, index) => index > 0 && paths[index - 1]! >= path)
    )
      context.addIssue({ code: 'custom', message: 'Manifest paths must be sorted and unique' });
  });
export type ProjectManifest = z.infer<typeof ProjectManifestSchema>;

/** Use only after ProjectManifestSchema has checked strict path order and
 * uniqueness. Compare the original UTF-16 strings exactly as the schema does. */
export function projectEntry(manifest: ProjectManifest, path: string): ProjectEntry | undefined {
  const entries = manifest.entries;
  let lo = 0,
    hi = entries.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const entry = entries[mid]!;
    if (entry.path === path) return entry;
    if (entry.path < path) lo = mid + 1;
    else hi = mid;
  }
}

const Prefix = ProjectPathSchema.optional();
export const ProjectToolCallSchema = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('project.list'),
    arguments: z.strictObject({
      pathPrefix: Prefix,
      cursor: Count.default(0),
      limit: z.number().int().min(1).max(100).default(100),
    }),
  }),
  z.strictObject({
    name: z.literal('project.read'),
    arguments: z.strictObject({
      path: ProjectPathSchema,
      offsetBytes: Count.default(0),
      maxBytes: z
        .number()
        .int()
        .min(1)
        .max(PROJECT_LIMITS.readBytes)
        .default(PROJECT_LIMITS.readBytes),
    }),
  }),
  z.strictObject({
    name: z.literal('project.search'),
    arguments: z.strictObject({
      query: z
        .string()
        .min(1)
        .max(256)
        .refine(
          (value) => new TextEncoder().encode(value).length <= 256 && !/[\r\n\0]/.test(value),
        ),
      pathPrefix: Prefix,
      cursor: Count.default(0),
      limit: z.number().int().min(1).max(50).default(50),
    }),
  }),
]);
export type ProjectToolCall = z.infer<typeof ProjectToolCallSchema>;
export const ProjectSourceRefSchema = z.strictObject({
  path: ProjectPathSchema,
  artifactHash: Hash,
  offsetBytes: Count.optional(),
  lengthBytes: Count.optional(),
});
export const ProjectToolResultSchema = z
  .strictObject({
    snapshotId: Id,
    manifestHash: Hash,
    status: z.enum(['OK', 'NOT_FOUND', 'INVALID_REQUEST', 'LIMIT_EXCEEDED', 'ERROR']),
    truncated: z.boolean(),
    nextCursor: Count.nullable(),
    nextOffsetBytes: Count.nullable(),
    sourceRefs: z.array(ProjectSourceRefSchema).max(100),
    scannedBytes: Count.max(PROJECT_LIMITS.totalBytes),
    payload: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('list'), entries: z.array(ProjectEntrySchema).max(100) }),
      z.strictObject({
        kind: z.literal('read'),
        path: ProjectPathSchema,
        text: z.string(),
        offsetBytes: Count,
        bytesRead: Count.max(PROJECT_LIMITS.readBytes),
      }),
      z.strictObject({
        kind: z.literal('search'),
        matches: z
          .array(
            z.strictObject({
              path: ProjectPathSchema,
              artifactHash: Hash,
              line: z.number().int().min(1),
              excerpt: z.string().max(1024),
            }),
          )
          .max(50),
      }),
      z.strictObject({
        kind: z.literal('error'),
        code: z.string().min(1).max(80),
        message: z.string().max(512),
        userFeedback: z.string().max(2048).optional(),
      }),
    ]),
  })
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= PROJECT_LIMITS.resultBytes,
    'Tool result exceeds32KiB',
  );
export type ProjectToolResult = z.infer<typeof ProjectToolResultSchema>;

/** Conservative admission bounds; actual consumed scan and result bytes are recorded separately. */
export function projectToolBounds(manifest: ProjectManifest, call: ProjectToolCall) {
  const scannedBytes =
    call.name === 'project.list'
      ? 0
      : call.name === 'project.search'
        ? manifest.totalBytes
        : (projectEntry(manifest, call.arguments.path)?.size ?? 0);
  return { maxScannedBytes: scannedBytes, maxResultBytes: PROJECT_LIMITS.resultBytes };
}
