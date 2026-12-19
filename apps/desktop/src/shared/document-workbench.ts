import { z } from 'zod';
import { ModeSchema } from '../../../../packages/contracts/src/index.js';
import { RevisionFileInputSchema } from '../../../../packages/contracts/src/review.js';
const TexRevisionSchema = RevisionFileInputSchema.pick({
  taskId: true,
  path: true,
  revisionHash: true,
});
export type TexRevision = z.infer<typeof TexRevisionSchema>;
/** One-based main-source line and physical page, PDF points from the top left. */
export type TexSyncPoint = { page: number; line: number; x: number; y: number };
export const documentKinds = ['pdf', 'docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls', 'tex'] as const;
export type DocumentKind = (typeof documentKinds)[number];
export function documentKind(name: string): DocumentKind | null {
  const ext = name.split('.').at(-1)?.toLowerCase();
  return documentKinds.find((kind) => kind === ext) ?? null;
}
export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
export const MAX_TEX_BYTES = 2 * 1024 * 1024;
const session = z.uuid(),
  text = z.string().max(MAX_TEX_BYTES);
export const DocumentCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('open'), family: z.enum(['documents', 'latex']) }),
  z.strictObject({
    action: z.literal('save'),
    session: session.nullable(),
    text,
    expected: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  }),
  z.strictObject({
    action: z.literal('compile'),
    session: session.nullable(),
    editor: session,
    text,
    workMode: ModeSchema.optional(),
    force: z.boolean().optional(),
    revision: TexRevisionSchema.optional(),
  }),
  z.strictObject({ action: z.literal('cancel'), editor: session }),
  z.strictObject({ action: z.literal('export'), editor: session }),
  z.strictObject({ action: z.literal('release'), session }),
]);
export type DocumentCommand = z.infer<typeof DocumentCommandSchema>;
export type PreviewFile = {
  type: 'file';
  session: string;
  name: string;
  kind: Exclude<DocumentKind, 'tex'>;
  data: Uint8Array;
};
export type DocumentReply =
  | PreviewFile
  | { type: 'file'; session: string; name: string; kind: 'tex'; data: string; hash: string }
  | { type: 'saved'; session: string; name: string; hash: string }
  | { type: 'compiled'; pdf: Uint8Array; log: string; sync?: TexSyncPoint[] }
  | { type: 'error'; log: string }
  | null;
