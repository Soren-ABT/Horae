import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { IdentifierSchema, RevisionSchema } from './index.js';
import { ProjectPathSchema, ProjectSnapshotSummarySchema } from './project.js';
import type { DiagnosticPosition, WorkspaceDiagnostic } from './workspace-diagnostics.js';

const Position = z.strictObject({
  line: z.number().int().min(0).max(1_048_576),
  character: z.number().int().min(0).max(1_048_576),
});
const WorkspaceLanguageRef = z.strictObject({
  taskId: IdentifierSchema,
  revisionHash: Hash.optional(),
});
export const WorkspaceLanguageSourceInputSchema = WorkspaceLanguageRef;
const Query = z.strictObject({ path: ProjectPathSchema, revisionHash: Hash.optional() });
export const WorkspaceLanguageQuerySchema = z.discriminatedUnion('operation', [
  Query.extend({
    operation: z.literal('diagnostics'),
    offset: z.number().int().min(0).max(2000).default(0),
    limit: z.number().int().min(1).max(100).default(50),
  }),
  Query.extend({ operation: z.literal('definition'), position: Position }),
  Query.extend({ operation: z.literal('references'), position: Position }),
  Query.extend({ operation: z.literal('hover'), position: Position }),
]);
export const WorkspaceLanguageInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  query: WorkspaceLanguageQuerySchema,
});

export const WorkspaceLanguageSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('WORKSPACE'),
    revisionHash: Hash,
    authorizationVersion: RevisionSchema,
  }),
  z.strictObject({
    kind: z.literal('PROJECT'),
    revisionHash: Hash,
    authorizationVersion: RevisionSchema,
    project: ProjectSnapshotSummarySchema,
  }),
]);
export type WorkspaceLanguageSource = z.infer<typeof WorkspaceLanguageSourceSchema>;
export type WorkspaceLanguageQuery = z.input<typeof WorkspaceLanguageQuerySchema>;
export type WorkspaceLanguageRequest = z.infer<typeof WorkspaceLanguageQuerySchema>;
export type WorkspaceLanguageProvider = {
  name: 'typescript' | 'pyright' | 'gopls';
  version: string | null;
};
export interface WorkspaceLanguageRange {
  start: DiagnosticPosition;
  end: DiagnosticPosition;
}
export interface WorkspaceLanguageLocation extends WorkspaceLanguageRange {
  path: string;
}
export interface WorkspaceLanguageHover {
  text: string;
  format: 'plaintext' | 'markdown';
  range: WorkspaceLanguageRange | null;
}
export interface WorkspaceLanguageResult {
  taskId: string;
  revisionHash: string;
  documentUri: string;
  artifactHash: string | null;
  provider: WorkspaceLanguageProvider | null;
  status: 'READY' | 'UNSUPPORTED' | 'MISSING' | 'UNAVAILABLE' | 'TIMEOUT' | 'TOO_LARGE';
  diagnostics: WorkspaceDiagnostic[];
  locations: WorkspaceLanguageLocation[];
  hover: WorkspaceLanguageHover | null;
  truncated: boolean;
  nextOffset: number | null;
}
