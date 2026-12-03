import { z } from 'zod';
import { GetUserWorkspaceFileInputSchema } from './user-task-commands.js';

export const WorkspaceDiagnosticsInputSchema = GetUserWorkspaceFileInputSchema.pick({
  taskId: true,
  path: true,
  revisionHash: true,
}).extend({
  offset: z.number().int().min(0).max(2_000).default(0),
  limit: z.number().int().min(1).max(100).default(30),
});

export const isTypeScriptDocument = (path: string): boolean =>
  /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path);

export type WorkspaceDiagnosticsRequest = z.input<typeof WorkspaceDiagnosticsInputSchema>;
export type WorkspaceDiagnosticsInput = z.infer<typeof WorkspaceDiagnosticsInputSchema>;

export interface DiagnosticPosition {
  /** Zero-based, measured in UTF-16 code units. */
  line: number;
  character: number;
}

export interface WorkspaceDiagnostic {
  code: string;
  severity: 'ERROR' | 'WARNING' | 'INFORMATION';
  message: string;
  start: DiagnosticPosition;
  end: DiagnosticPosition;
}

export interface WorkspaceDiagnosticsPage {
  version: 1;
  taskId: string;
  revisionHash: string;
  documentUri: string;
  artifactHash: string | null;
  provider: { name: string; version: string } | null;
  status: 'READY' | 'UNSUPPORTED' | 'MISSING' | 'TOO_LARGE';
  items: WorkspaceDiagnostic[];
  nextOffset: number | null;
  truncated: boolean;
}
