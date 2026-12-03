import { z } from 'zod';
import { ArtifactHashSchema, IdentifierSchema } from './index.js';
import { ProjectPathSchema } from './project.js';

import type { WorkspaceFileChange } from './session-stream.js';
export {
  MAX_WORKSPACE_WATCH_CHANGES,
  type WorkspaceFileChange,
  type WorkspaceWatchEvent,
} from './session-stream.js';

export const WorkspaceWatchInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  path: ProjectPathSchema.optional(),
  afterRevision: ArtifactHashSchema.optional(),
});

/** Private controller reply. Host paths never appear in the HTTP stream. */
export interface WorkspaceWatchSource {
  workspaceId: string;
  authorizationVersion: number;
  revisionHash: string;
  roots: Array<{ prefix: string; directory: string }>;
  changes: WorkspaceFileChange[] | null;
}
