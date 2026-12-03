import { z } from 'zod';
import { IdentifierSchema, type TaskStatus } from './index.js';
import type { TaskView } from './task-view.js';
import type { NavigationSnapshot, ConversationRecord } from './navigation.js';
import type { ScheduledNotice } from './scheduled-task.js';

export const DesktopReadInputSchema = z.strictObject({
  taskId: IdentifierSchema.nullable().default(null),
  archived: z.boolean().default(false),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z
    .strictObject({
      catalogHash: z.string().regex(/^[a-f0-9]{64}$/),
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      anchor: z
        .strictObject({
          pinned: z.number().int().min(0).max(1),
          sortAt: z.string().max(128),
          taskId: IdentifierSchema,
        })
        .optional(),
    })
    .optional(),
  afterEvent: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  knownConfigurationHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type DesktopReadInput = z.input<typeof DesktopReadInputSchema>;
export interface DesktopReadCursor {
  catalogHash: string;
  offset: number;
  anchor?: { pinned: number; sortAt: string; taskId: string };
}
export type DesktopConfiguration = Pick<NavigationSnapshot, 'projects' | 'presets' | 'preferences'>;
export type DesktopNavigation = Pick<NavigationSnapshot, 'conversations'> &
  (DesktopConfiguration | { projects: null; presets: null; preferences: null });
export interface DesktopReadPage {
  navigation: DesktopNavigation;
  configurationHash: string;
  selectedConversation: ConversationRecord | null;
  view: TaskView | null;
  taskStatuses: Record<string, TaskStatus>;
  total: number;
  nextCursor: DesktopReadCursor | null;
  /** Additive cursor for clients that accept anchors; nextCursor retains the legacy shape. */
  seekCursor?: DesktopReadCursor | null;
  eventCursor: number;
  completions: Array<{ taskId: string; title: string }>;
  scheduledNotices?: ScheduledNotice[];
  hasMoreEvents?: true;
}
export interface DesktopRuntimeState {
  runtime: { node: string; sqlite: string; protocolVersion: number; ownerEpoch: number };
  capabilities: {
    modelExecution: boolean;
    codeExecution: boolean;
    ultra: boolean;
    background: boolean;
    credentials: boolean;
  };
  connectionCount: number;
  backend: 'stdio-preview' | 'native-pipe';
  notice: string;
}
export interface DesktopReadResult extends DesktopReadPage {
  bootstrap: DesktopRuntimeState;
}
/** Shared by Electron and the daemon client; input and output stay associated. */
export interface DesktopReadApi {
  readDesktop(input: DesktopReadInput): Promise<DesktopReadResult>;
}
