import { z } from 'zod';
import { IdentifierSchema } from './index.js';

const Task = { taskId: IdentifierSchema };
const Session = { ...Task, sessionId: z.uuid() };
const cols = z.number().int().min(1).max(500);
const rows = z.number().int().min(1).max(300);

export const TerminalSessionInputSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('OPEN'),
    ...Task,
    cols: cols.optional(),
    rows: rows.optional(),
  }),
  z.strictObject({
    action: z.literal('READ'),
    ...Task,
    after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    waitMs: z.number().int().min(0).max(2_000).optional(),
  }),
  z.strictObject({
    action: z.literal('INPUT'),
    ...Session,
    text: z.string().min(1).max(8_192),
  }),
  z.strictObject({ action: z.literal('RESIZE'), ...Session, cols, rows }),
  z.strictObject({ action: z.literal('CLOSE'), ...Session }),
]);
export type TerminalSessionInput = z.infer<typeof TerminalSessionInputSchema>;

export interface TerminalSessionView {
  taskId: string;
  sessionId: string;
  rootPath: string;
  unavailablePrimaryRoot?: string;
  state: 'RUNNING' | 'EXITED' | 'FAILED';
  exitCode: number | null;
  output: string;
  outputStart: number;
  outputEnd: number;
}
