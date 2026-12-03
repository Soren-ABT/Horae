import type { z } from 'zod';
import { HoraeError } from '../../contracts/src/index.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type { ModelBackend } from '../../contracts/src/model-backend.js';
import {
  frozenModelSupportsVision,
  type TaskResourceSnapshot,
} from '../../contracts/src/model-resources.js';
import { ProviderImageSchema } from '../../contracts/src/model-execution.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { DialogueHistoryPage } from './reasoning-dialogue-context.js';

const MAX_IMAGE_BYTES = 1_050_000;
const MAX_IMAGE_DIMENSION = 2000;

export type DialogueImagePage = {
  kind: 'image';
  id: string;
  artifactHash: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
};

export type DialogueUnavailablePage = {
  kind: 'unavailable';
  id: string;
  artifactHash: string;
  reason:
    | 'MISSING_ORIGINAL'
    | 'UNSUPPORTED_MEDIA'
    | 'VISION_REQUIRED'
    | 'IMAGE_CONTEXT_LIMIT'
    | 'SINGLE_IMAGE_LIMIT';
};

export type DialogueProviderImage = z.infer<typeof ProviderImageSchema>;

function jpegDimensions(bytes: Buffer) {
  if (
    bytes.length < 11 ||
    bytes.readUInt16BE(0) !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    return null;
  let cursor = 2;
  while (cursor < bytes.length) {
    if (bytes[cursor++] !== 0xff) return null;
    while (bytes[cursor] === 0xff) cursor++;
    const marker = bytes[cursor++];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || cursor + 2 > bytes.length)
      return null;
    const length = bytes.readUInt16BE(cursor);
    if (length < 2 || cursor + length > bytes.length) return null;
    if (marker === 0xc0 || marker === 0xc2) {
      if (length < 11 || bytes[cursor + 2] !== 8) return null;
      const height = bytes.readUInt16BE(cursor + 3);
      const width = bytes.readUInt16BE(cursor + 5);
      const components = bytes[cursor + 7];
      if (
        components === undefined ||
        (components !== 1 && components !== 3 && components !== 4) ||
        length !== 8 + 3 * components ||
        width < 1 ||
        height < 1 ||
        width > MAX_IMAGE_DIMENSION ||
        height > MAX_IMAGE_DIMENSION
      )
        return null;
      return { width, height };
    }
    cursor += length;
  }
  return null;
}

export function describeDialogueImage(
  id: string,
  artifactHash: string,
  bytes: Buffer,
): DialogueImagePage | null {
  if (bytes.length > MAX_IMAGE_BYTES) return null;
  const dimensions = jpegDimensions(bytes);
  if (!dimensions) return null;
  return { kind: 'image', id, artifactHash, mimeType: 'image/jpeg', ...dimensions };
}

export function loadDialogueImage(
  artifacts: ArtifactStore,
  source: DialogueImagePage,
): DialogueProviderImage {
  const bytes = artifacts.read(source.artifactHash, MAX_IMAGE_BYTES);
  const dimensions = jpegDimensions(bytes);
  if (
    source.mimeType !== 'image/jpeg' ||
    dimensions?.width !== source.width ||
    dimensions?.height !== source.height
  )
    throw new HoraeError(
      'REASONING_HISTORY_STALE',
      'The recalled image differs from its frozen original',
    );
  return ProviderImageSchema.parse({
    artifactHash: source.artifactHash,
    mimeType: source.mimeType,
    width: source.width,
    height: source.height,
    data: bytes.toString('base64'),
  });
}

function dialogueImageInputAllowance(image: DialogueImagePage) {
  return 1536 + 4 * Math.ceil(image.width / 16) * Math.ceil(image.height / 16);
}

export function dialogueSeatImages(
  store: Store,
  artifacts: ArtifactStore,
  taskId: string,
  slot: CollaborationSlot,
  pages: DialogueHistoryPage[],
  textBytes: number,
) {
  const image = pages.findLast((page): page is DialogueImagePage => page.kind === 'image');
  if (!image) return { pages, images: [], sourceId: undefined };
  const backend = store.getRecord<{ backend?: ModelBackend }>(
    'connection',
    slot.modelBinding.connectionId,
  )?.backend;
  const vision =
    (slot.modelBinding.adapterProfile === 'vision-text-v1' ||
      frozenModelSupportsVision(
        store.getRecord<TaskResourceSnapshot>('task-resources', taskId),
        slot.modelBinding,
      )) &&
    backend?.kind !== 'copilot' &&
    backend?.kind !== 'ollama';
  const remaining = slot.priceProfile.inputTokenCeiling - slot.maxOutputTokens - textBytes;
  const hasBudget = remaining >= dialogueImageInputAllowance(image);
  const images = vision && hasBudget ? [loadDialogueImage(artifacts, image)] : [];
  const reason = !vision ? 'VISION_REQUIRED' : 'IMAGE_CONTEXT_LIMIT';
  const visible = images.length === 1 ? image : undefined;
  return {
    pages: pages.flatMap<DialogueHistoryPage>((page) => {
      if (page.kind !== 'image' || page === visible) return [page];
      return [
        {
          kind: 'unavailable',
          id: page.id,
          artifactHash: page.artifactHash,
          reason: images.length ? 'SINGLE_IMAGE_LIMIT' : reason,
        },
      ];
    }),
    images,
    sourceId: visible?.id,
  };
}
