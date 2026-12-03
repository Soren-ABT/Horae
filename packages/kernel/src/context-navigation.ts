import { createHash } from 'node:crypto';

export const CONTEXT_NAVIGATION_POLICY = 'literal-prefix-v1' as const;
export const CONTEXT_NAVIGATION_BYTES = 8 * 1024;
export const CONTEXT_NAVIGATION_PREVIEW_BYTES = 256;

export interface ContextNavigationSource {
  kind: 'message' | 'tool';
  id: string;
  artifactHash: string;
  text: string;
}

/** A literal UTF-8 prefix, never a semantic summary or a completeness claim about the task. */
export function contextNavigationCard(source: ContextNavigationSource, maxPreviewBytes: number) {
  const bytes = Buffer.from(source.text);
  let end = Math.min(bytes.length, Math.max(0, Math.floor(maxPreviewBytes)));
  // Stop before a partial code point rather than inserting a replacement character.
  while (end < bytes.length && end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  const preview = bytes.subarray(0, end).toString('utf8');
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  return {
    strategy: CONTEXT_NAVIGATION_POLICY,
    authority: source.kind === 'message' ? 'untrusted-assistant-work' : 'untrusted-source-evidence',
    sourceArtifactHash: source.artifactHash,
    sourceTextHash: hash(source.text),
    sourceBytes: bytes.length,
    preview,
    previewBytes: end,
    previewHash: hash(preview),
    complete: end === bytes.length,
    read:
      source.kind === 'message'
        ? { kind: 'recall' as const, recallMessageIds: [source.id] }
        : { kind: 'recall' as const, recallToolRequestIds: [source.id] },
  };
}

export type ContextNavigationCard = ReturnType<typeof contextNavigationCard>;
export interface ContextNavigationManifest {
  policyVersion: typeof CONTEXT_NAVIGATION_POLICY;
  maxAddedBytes: number;
  addedBytes: number;
  sources: Array<{
    kind: ContextNavigationSource['kind'];
    id: string;
    sourceArtifactHash: string;
    sourceTextHash: string;
    sourceBytes: number;
    previewBytes: number;
    previewHash: string;
    complete: boolean;
  }>;
}
