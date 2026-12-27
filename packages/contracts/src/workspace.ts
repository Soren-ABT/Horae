import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import {
  PROJECT_LIMITS,
  ProjectPathSchema,
  ProjectSnapshotSummarySchema,
  ProjectToolCallSchema,
  ProjectToolResultSchema,
} from './project.js';

export const WORKSPACE_POLICY_VERSION = 'workspace-v1' as const;
export const WORKSPACE_LIMITS = Object.freeze({
  edits: 16,
  hunks: 16,
  revisionPaths: PROJECT_LIMITS.files * 2,
  callBytes: 65536,
  writtenBytes: 1024 * 1024,
  revisions: 1000,
});
const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);
const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Content = z
  .string()
  .max(WORKSPACE_LIMITS.callBytes)
  .refine((value) => !/[\0\p{Surrogate}]/u.test(value), 'Text must be valid Unicode without NUL');
export const WorkspaceRootSchema = z.strictObject({
  /** Virtual prefix for files in an additional directory: `root-1/...`. */
  alias: z.string().regex(/^root-[1-9][0-9]*$/),
  path: z.string().min(1).max(4096),
});
export type WorkspaceRoot = z.infer<typeof WorkspaceRootSchema>;
export const WorkspaceChangeSchema = z
  .strictObject({
    path: ProjectPathSchema,
    beforeHash: Hash.nullable(),
    afterHash: Hash.nullable(),
  })
  .refine((value) => value.beforeHash !== value.afterHash, 'Change must alter content');
export type WorkspaceChange = z.infer<typeof WorkspaceChangeSchema>;
export const WorkspaceRevisionSchema = z
  .strictObject({
    version: z.literal(1),
    kind: z.literal('workspace-revision'),
    policyVersion: z.literal(WORKSPACE_POLICY_VERSION),
    workspaceId: Id,
    baseSnapshotId: Id,
    baseManifestHash: Hash,
    parentRevisionHash: Hash.nullable(),
    sequence: Count.max(WORKSPACE_LIMITS.revisions),
    project: ProjectSnapshotSummarySchema,
    /**
     * The real project directory this working copy mirrors.
     *
     * Absent on revisions written before direct workspaces existed; those stay
     * content-addressed and never touch a source directory.
     */
    sourceRoot: z.string().min(1).max(4096).optional(),
    /** Additional directories, addressed as `<alias>/<relative path>`. */
    roots: z.array(WorkspaceRootSchema).max(8).optional(),
    changes: z.array(WorkspaceChangeSchema).max(WORKSPACE_LIMITS.revisionPaths),
  })
  .superRefine((value, context) => {
    if (
      value.project.id !== value.workspaceId ||
      (value.sequence === 0) !== (value.parentRevisionHash === null) ||
      (value.sequence === 0) !== (value.changes.length === 0) ||
      (value.sequence === 0 && value.project.manifestHash !== value.baseManifestHash)
    )
      context.addIssue({ code: 'custom', message: 'Invalid workspace revision identity' });
    const paths = value.changes.map((change) => change.path);
    if (
      new Set(paths.map((path) => path.toLowerCase())).size !== paths.length ||
      paths.some((path, index) => index > 0 && paths[index - 1]! >= path)
    )
      context.addIssue({ code: 'custom', message: 'Changes must be sorted and unique' });
  });
export type WorkspaceRevision = z.infer<typeof WorkspaceRevisionSchema>;
export function workspaceWriteScope(revision: Pick<WorkspaceRevision, 'sourceRoot'>) {
  return revision.sourceRoot ? ('PROJECT_DIRECTORY' as const) : ('WORKING_COPY' as const);
}
export const WorkspaceEditSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('create'),
    path: ProjectPathSchema,
    expectedHash: z.null(),
    content: Content,
  }),
  z.strictObject({
    op: z.literal('write'),
    path: ProjectPathSchema,
    expectedHash: Hash,
    content: Content,
  }),
  z.strictObject({
    op: z.literal('replace'),
    path: ProjectPathSchema,
    expectedHash: Hash,
    oldText: Content.refine((value) => value.length > 0),
    newText: Content,
  }),
  z.strictObject({ op: z.literal('delete'), path: ProjectPathSchema, expectedHash: Hash }),
  z.strictObject({
    op: z.literal('append'),
    path: ProjectPathSchema,
    expectedHash: Hash,
    content: Content.min(1).describe(
      'Text to add at EOF of an existing file. Include any needed line breaks explicitly.',
    ),
  }),
  z.strictObject({
    op: z.literal('patch'),
    path: ProjectPathSchema,
    expectedHash: Hash,
    hunks: z
      .array(z.strictObject({ oldText: Content.min(1), newText: Content }))
      .min(1)
      .max(WORKSPACE_LIMITS.hunks)
      .describe(
        'Use one patch per file. Each oldText must uniquely match the same original file. Hunks cannot overlap. All changes are applied together.',
      ),
  }),
  z.strictObject({
    op: z.literal('copy'),
    path: ProjectPathSchema,
    expectedHash: z.null(),
    sourcePath: ProjectPathSchema.describe(
      'Create one new file from the verified source in this exact revision, unchanged. Omit content. Only when the host offers this copy.',
    ),
  }),
]);
export type WorkspaceEdit = z.infer<typeof WorkspaceEditSchema>;
const [List, Read, Search] = ProjectToolCallSchema.options;
export const WorkspaceToolCallSchema = z.discriminatedUnion('name', [
  List.extend({ name: z.literal('workspace.list') }),
  Read.extend({ name: z.literal('workspace.read') }),
  Search.extend({ name: z.literal('workspace.search') }),
  z.strictObject({
    name: z.literal('workspace.edit'),
    arguments: z.strictObject({
      expectedRevisionHash: Hash,
      edits: z
        .array(WorkspaceEditSchema)
        .min(1)
        .max(WORKSPACE_LIMITS.edits)
        .superRefine((edits, context) => {
          if (edits.length !== 1 && edits.some((e) => e.op === 'copy'))
            context.addIssue({ code: 'custom', message: 'Submit the verified copy separately.' });
          const indices = new Map<string, number>();
          for (const [index, edit] of edits.entries()) {
            const path = edit.path.toLowerCase();
            const first = indices.get(path);
            if (first !== undefined) {
              context.addIssue({
                code: 'custom',
                path: [index, 'path'],
                message: `Same file as edits[${first}]. Use one edit per path. Combine non-overlapping hunks in one patch if offered.`,
              });
              return;
            }
            indices.set(path, index);
          }
        }),
    }),
  }),
]);
export type WorkspaceToolCall = z.infer<typeof WorkspaceToolCallSchema>;
export const WorkspaceToolResultSchema = z
  .strictObject({
    ...ProjectToolResultSchema.shape,
    workspaceId: Id,
    revisionHash: Hash,
    status: z.enum(['OK', 'NOT_FOUND', 'INVALID_REQUEST', 'LIMIT_EXCEEDED', 'ERROR', 'CONFLICT']),
    payload: z.discriminatedUnion('kind', [
      ...ProjectToolResultSchema.shape.payload.options,
      z.strictObject({
        kind: z.literal('edit'),
        nextRevisionHash: Hash,
        changes: z.array(WorkspaceChangeSchema).min(1).max(WORKSPACE_LIMITS.edits),
        writtenBytes: Count.max(WORKSPACE_LIMITS.writtenBytes),
      }),
    ]),
  })
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= PROJECT_LIMITS.resultBytes,
    'Workspace result exceeds 32 KiB',
  );
export type WorkspaceToolResult = z.infer<typeof WorkspaceToolResultSchema>;
export interface WorkspaceChangesPage {
  workspaceId: string;
  revisionHash: string;
  baseSnapshotId: string;
  baseManifestHash: string;
  changes: WorkspaceChange[];
  totalChanges: number;
  nextAfterPath: string | null;
  hasMore: boolean;
}

export const WorkspaceFileInputSchema = z.strictObject({
  path: ProjectPathSchema,
  side: z.enum(['BASE', 'HEAD']),
  offsetBytes: Count.default(0),
  maxBytes: z.number().int().min(1).max(PROJECT_LIMITS.readBytes).default(PROJECT_LIMITS.readBytes),
});
export type WorkspaceFileInput = z.infer<typeof WorkspaceFileInputSchema>;
export const WorkspaceFilePageSchema = z
  .strictObject({
    workspaceId: Id,
    revisionHash: Hash,
    path: ProjectPathSchema,
    side: z.enum(['BASE', 'HEAD']),
    artifactHash: Hash.nullable(),
    fileBytes: Count.max(PROJECT_LIMITS.fileBytes),
    offsetBytes: Count,
    bytesRead: Count.max(PROJECT_LIMITS.readBytes),
    text: z.string(),
    nextOffsetBytes: Count.nullable(),
    truncated: z.boolean(),
    missing: z.boolean(),
  })
  .superRefine((value, context) => {
    if (
      new TextEncoder().encode(value.text).length !== value.bytesRead ||
      value.offsetBytes + value.bytesRead > value.fileBytes ||
      value.missing !== (value.artifactHash === null) ||
      (value.missing && (value.fileBytes !== 0 || value.offsetBytes !== 0)) ||
      value.truncated !== value.offsetBytes + value.bytesRead < value.fileBytes ||
      value.nextOffsetBytes !== (value.truncated ? value.offsetBytes + value.bytesRead : null) ||
      new TextEncoder().encode(JSON.stringify(value)).length > PROJECT_LIMITS.resultBytes
    )
      context.addIssue({ code: 'custom', message: 'Inconsistent or overlarge file page' });
  });
export type WorkspaceFilePage = z.infer<typeof WorkspaceFilePageSchema>;
